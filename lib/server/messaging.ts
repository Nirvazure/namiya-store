import { Prisma, type Thread } from "@prisma/client";
import { z } from "zod";
import type { ThreadDetail, ThreadListResponse, ThreadSummary } from "@/domain/threads";
import type { Shop } from "@/domain/shops";
import { getSystemShop } from "@/domain/shops";
import { prisma } from "@/lib/server/db";
import { fail } from "@/lib/server/http";
import { participantRole, requestId, textField } from "@/lib/server/messaging-policy";
import { lockShop } from "./shop-lock";
import { serializable } from "./transaction";
export { serializable } from "./transaction";

type Db = Prisma.TransactionClient;
const includeMessages = { messages: { orderBy: { seq: "asc" as const } } };
export type LoadedThread = Prisma.ThreadGetPayload<{ include: typeof includeMessages }>;
type SummaryThread = Omit<LoadedThread, "messages"> & { messages: Pick<LoadedThread["messages"][number], "role" | "status" | "source" | "createdAt" | "leaseUntil">[] };

function validated<T>(work: () => T): T {
  try { return work(); } catch (error) { return fail(400, error instanceof Error ? error.message : "输入无效。"); }
}

export async function authorizedThread(id: string, userId: string, db: Db = prisma): Promise<LoadedThread> {
  const thread = await db.thread.findUnique({ where: { id }, include: includeMessages });
  if (!thread || !participantRole(thread, userId)) fail(404, "找不到这封通信。");
  return thread;
}

async function shopName(id: string, db: Db = prisma) {
  const system = getSystemShop(id);
  if (system) return system.name;
  const shop = await db.shop.findUnique({ where: { id }, select: { published: true } });
  return (shop?.published as Shop | null)?.name ?? "小店";
}

export function threadSummary(thread: SummaryThread, userId: string, name: string): ThreadSummary {
  const role = participantRole(thread, userId);
  if (!role) fail(404, "找不到这封通信。");
  const lastIncoming = thread.messages.filter(message => message.status === "completed" && (role === "owner" ? message.role === "visitor" : message.role !== "visitor")).at(-1);
  const readAt = role === "owner" ? thread.ownerReadAt : thread.visitorReadAt;
  const pending = thread.messages.find(message => message.source === "openai" && message.status !== "completed");
  return projectSummary(thread, userId, name, Boolean(lastIncoming && (!readAt || lastIncoming.createdAt > readAt)),
    pending?.status === "processing" ? pending.leaseUntil : null);
}

function projectSummary(thread: Thread, userId: string, name: string, unread: boolean, leaseUntil: Date | null): ThreadSummary {
  const role = participantRole(thread, userId);
  if (!role) fail(404, "找不到这封通信。");
  const generationStatus = leaseUntil || thread.generationStatus === "generating"
    ? leaseUntil && leaseUntil > new Date() ? "generating" : "failed"
    : thread.generationStatus === "pending" && Date.now() - thread.updatedAt.getTime() > 120_000 ? "failed"
    : thread.generationStatus as ThreadSummary["generationStatus"];
  // Deliberate allowlist: internal participant IDs, storage paths and leases never leave the server.
  return { id: thread.id, shopId: thread.shopId, shopName: name, title: thread.title, signature: thread.signature,
    viewerRole: role, isAi: thread.shopId === "grandpa", unread,
    blocked: thread.blockedByOwner || thread.blockedByVisitor, generationStatus, updatedAt: thread.updatedAt.toISOString() };
}

export async function threadDetail(id: string, userId: string, afterSeq = 0): Promise<ThreadDetail> {
  if (!Number.isInteger(afterSeq) || afterSeq < 0 || afterSeq > 2_147_483_647) fail(400, "信件序号无效。");
  // The cursor advances only over visible, acknowledged messages. A pending AI reply
  // stays beyond it until completion, even if the same sequence is retried.
  const thread = await prisma.thread.findUnique({
    where: { id, OR: [{ visitorId: userId }, { shopOwnerId: userId }] },
    include: { messages: { where: { seq: { gt: afterSeq } }, orderBy: { seq: "asc" },
      select: { id: true, seq: true, role: true, body: true, source: true, status: true, createdAt: true, leaseUntil: true } } },
  });
  if (!thread || !participantRole(thread, userId)) fail(404, "找不到这封通信。");
  return { thread: threadSummary(thread, userId, await shopName(thread.shopId)), messages: thread.messages.filter(message => message.status === "completed").map(message => ({ id: message.id, body: message.body,
    seq: message.seq, role: message.role as "visitor" | "owner" | "system", source: message.source as "human" | "openai", createdAt: message.createdAt.toISOString() })) };
}

function unreadPredicate(userId: string) {
  return Prisma.sql`EXISTS (
      SELECT 1 FROM "namiya_store"."messages" m
      WHERE m."threadId" = t.id AND m.status = 'completed' AND (
        (t."visitorId" = ${userId}::uuid AND m.role <> 'visitor'
          AND (t."visitorReadAt" IS NULL OR m."createdAt" > t."visitorReadAt"))
        OR (t."shopOwnerId" = ${userId}::uuid AND m.role = 'visitor'
          AND (t."ownerReadAt" IS NULL OR m."createdAt" > t."ownerReadAt"))
      )
    )`;
}

export async function hasUnread(userId: string): Promise<boolean> {
  const [result] = await prisma.$queryRaw<{ unread: boolean }[]>(Prisma.sql`
    SELECT EXISTS (SELECT 1 FROM "namiya_store"."threads" t
      WHERE (t."visitorId" = ${userId}::uuid OR t."shopOwnerId" = ${userId}::uuid)
        AND ${unreadPredicate(userId)}) AS unread`);
  return result.unread;
}

const pageSize = 25;
const mailboxCursor = z.object({
  box: z.enum(["all", "inbox", "sent"]), unread: z.boolean(), cutoff: z.string().datetime(),
  activity: z.string().datetime(), id: z.string().min(1).max(128),
});

function parseCursor(value: string, box: string, unread: boolean) {
  try {
    if (value.length > 1024 || !/^[A-Za-z0-9_-]+$/.test(value)) throw new Error();
    const cursor = mailboxCursor.parse(JSON.parse(Buffer.from(value, "base64url").toString("utf8")));
    if (cursor.box !== box || cursor.unread !== unread || cursor.activity > cursor.cutoff) throw new Error();
    return cursor;
  } catch { return fail(400, "信箱位置已失效，请刷新信箱。"); }
}

type MailboxRow = Thread & { cursorActivity: Date; cursorCutoff: Date; unread: boolean; leaseUntil: Date | null };
export async function listThreads(userId: string, box: string | null, cursor: string | null = null, filter: string | null = null): Promise<ThreadListResponse> {
  box ??= "all";
  if (box !== "all" && box !== "inbox" && box !== "sent") fail(400, "未知信箱。");
  if (filter !== null && filter !== "1" && filter !== "0") fail(400, "未知未读筛选条件。");
  const unread = filter === "1";
  const previous = cursor === null ? null : parseCursor(cursor, box, unread);
  const scope = box === "inbox" ? Prisma.sql`t."shopOwnerId" = ${userId}::uuid`
    : box === "sent" ? Prisma.sql`t."visitorId" = ${userId}::uuid`
    : Prisma.sql`(t."visitorId" = ${userId}::uuid OR t."shopOwnerId" = ${userId}::uuid)`;
  const after = previous ? Prisma.sql`AND (activity, id) < (${previous.activity}::timestamp, ${previous.id})` : Prisma.empty;
  // Freeze ordering by the latest delivered letter at the first page's cutoff. A read
  // receipt or a new reply must not move an unseen thread ahead of our cursor.
  // Match the DB's timestamp(3) default. Encode both wall-clock values as UTC
  // for transport so a driver's local time zone cannot shift them between pages.
  const rows = await prisma.$queryRaw<MailboxRow[]>(Prisma.sql`
    WITH snapshot AS (SELECT COALESCE(${previous?.cutoff ?? null}::timestamp, LOCALTIMESTAMP(3)) AS cutoff),
    mailbox AS (
      SELECT t.*, cutoff, ${unreadPredicate(userId)} AS unread,
        (SELECT MAX(m."createdAt") FROM "namiya_store"."messages" m
          WHERE m."threadId" = t.id AND m.status = 'completed' AND m."createdAt" <= cutoff) AS activity,
        (SELECT m."leaseUntil" FROM "namiya_store"."messages" m
          WHERE m."threadId" = t.id AND m.source = 'openai' AND m.status = 'processing'
          ORDER BY m.seq DESC LIMIT 1) AS "leaseUntil"
      FROM "namiya_store"."threads" t CROSS JOIN snapshot WHERE ${scope}
    )
    SELECT *, activity AT TIME ZONE 'UTC' AS "cursorActivity", cutoff AT TIME ZONE 'UTC' AS "cursorCutoff"
    FROM mailbox WHERE activity IS NOT NULL ${unread ? Prisma.sql`AND unread` : Prisma.empty} ${after}
    ORDER BY activity DESC, id DESC LIMIT ${pageSize + 1}`);
  const threads = rows.slice(0, pageSize);
  const last = threads.at(-1);
  const ids = [...new Set(threads.map(thread => thread.shopId))].filter(id => !getSystemShop(id));
  const shops = ids.length ? await prisma.shop.findMany({ where: { id: { in: ids } }, select: { id: true, published: true } }) : [];
  const names = new Map(shops.map(shop => [shop.id, (shop.published as Shop | null)?.name]));
  return {
    threads: threads.map(thread => projectSummary(thread, userId, getSystemShop(thread.shopId)?.name ?? names.get(thread.shopId) ?? "小店", thread.unread, thread.leaseUntil)),
    nextCursor: rows.length > pageSize && last ? Buffer.from(JSON.stringify({
      box, unread, cutoff: last.cursorCutoff, activity: last.cursorActivity, id: last.id,
    })).toString("base64url") : null,
  };
}

async function checkRate(db: Db, userId: string) {
  const recent = await db.message.count({ where: { source: "human", createdAt: { gt: new Date(Date.now() - 60_000) }, OR: [
    { role: "visitor", thread: { visitorId: userId } }, { role: "owner", thread: { shopOwnerId: userId } },
  ] } });
  if (recent >= 5) fail(429, "信已在路上，请稍等一分钟再寄。");
  const daily = await db.message.count({ where: { source: "human", createdAt: { gt: new Date(Date.now() - 86_400_000) }, OR: [
    { role: "visitor", thread: { visitorId: userId } }, { role: "owner", thread: { shopOwnerId: userId } },
  ] } });
  if (daily >= 100) fail(429, "今天已经寄出了很多信，请明天再来。");
}

export async function createThread(userId: string, input: Record<string, unknown>) {
  if (!input || typeof input !== "object" || Array.isArray(input)) fail(400, "提交的数据格式不正确。");
  const fields = validated(() => ({ shopId: textField(input.shopId, 100), title: textField(input.title ?? "", 120, false), body: textField(input.body, 10_000),
    signature: input.signature === null || input.signature === undefined ? null : textField(input.signature, 40) || null, clientRequestId: requestId(input.clientRequestId) }));
  const id = await serializable(async db => {
    const existing = await db.thread.findUnique({ where: { visitorId_clientRequestId: { visitorId: userId, clientRequestId: fields.clientRequestId } }, include: includeMessages });
    if (existing) {
      if (existing.shopId !== fields.shopId || existing.title !== fields.title || existing.signature !== fields.signature || existing.messages[0]?.body !== fields.body) fail(409, "这个投递标识已经用于另一封信。");
      return existing.id;
    }
    let ownerId: string | null = null;
    const system = getSystemShop(fields.shopId);
    if (system && system.id !== "grandpa") fail(409, "这家示例小店暂不接信。");
    if (!system) {
      const shop = await lockShop(db, { id: fields.shopId });
      if (!shop?.published) fail(404, "这家小店尚未开门。");
      if (shop.isOpen === false) fail(409, "这家店暂时关门，已有往来仍可回自己店里继续。");
      if (!(shop.acceptingLetters ?? (shop.published as Shop).acceptingLetters)) fail(409, "店主暂时暂停接收新来信。");
      ownerId = shop.ownerId;
      if (ownerId === userId) fail(400, "请到另一家小店投递心事。");
    }
    await checkRate(db, userId);
    const thread = await db.thread.create({ data: { shopId: fields.shopId, shopOwnerId: ownerId, visitorId: userId, title: fields.title, signature: fields.signature,
      clientRequestId: fields.clientRequestId, visitorReadAt: new Date(), generationStatus: fields.shopId === "grandpa" ? "pending" : "idle",
      messages: { create: { seq: 1, role: "visitor", source: "human", status: "completed", body: fields.body, clientRequestId: fields.clientRequestId } } } });
    return thread.id;
  });
  return threadDetail(id, userId);
}

export async function appendMessage(id: string, userId: string, input: Record<string, unknown>) {
  if (!input || typeof input !== "object" || Array.isArray(input)) fail(400, "提交的数据格式不正确。");
  const fields = validated(() => ({ body: textField(input.body, 10_000), clientRequestId: requestId(input.clientRequestId) }));
  await serializable(async db => {
    const thread = await authorizedThread(id, userId, db);
    const role = participantRole(thread, userId)!;
    const existing = thread.messages.find(message => message.clientRequestId === fields.clientRequestId);
    if (existing) {
      if (existing.role !== role || existing.body !== fields.body) fail(409, "这个投递标识已被使用。");
      return;
    }
    if (thread.blockedByOwner || thread.blockedByVisitor) fail(409, "这段通信已被屏蔽。");
    if (thread.shopId === "grandpa" && thread.generationStatus !== "idle") fail(409, "请先等待或重试爷爷上一封回信。");
    await checkRate(db, userId);
    await db.message.create({ data: { threadId: id, seq: (thread.messages.at(-1)?.seq ?? 0) + 1, role, source: "human", status: "completed", body: fields.body, clientRequestId: fields.clientRequestId } });
    await db.thread.update({ where: { id }, data: { updatedAt: new Date(), ...(role === "owner" ? { ownerReadAt: new Date() } : { visitorReadAt: new Date() }),
      generationStatus: thread.shopId === "grandpa" ? "pending" : "idle" } });
  });
  return threadDetail(id, userId);
}

export async function markRead(id: string, userId: string, throughMessageId?: string) {
  await serializable(async db => {
    const thread = await db.thread.findUnique({ where: { id }, include: { messages: {
      where: { status: "completed", id: throughMessageId }, orderBy: { seq: "desc" }, take: 1, select: { createdAt: true },
    } } });
    if (!thread || !participantRole(thread, userId)) fail(404, "找不到这封通信。");
    const through = thread.messages[0];
    if (throughMessageId !== undefined && !through) fail(400, "已读标识不属于这段通信。");
    // The browser supplies its rendered last message, so letters arriving after its GET stay unread.
    const nextReadAt = through?.createdAt ?? thread.createdAt;
    const isOwner = participantRole(thread, userId) === "owner";
    const previous = isOwner ? thread.ownerReadAt : thread.visitorReadAt;
    if (previous && previous >= nextReadAt) return;
    await db.thread.update({ where: { id }, data: isOwner ? { ownerReadAt: nextReadAt } : { visitorReadAt: nextReadAt } });
  });
  return { ok: true };
}

export async function blockThread(id: string, userId: string, blocked: unknown) {
  if (typeof blocked !== "boolean") fail(400, "请提供屏蔽状态。");
  await serializable(async db => {
    const thread = await authorizedThread(id, userId, db);
    await db.thread.update({ where: { id }, data: participantRole(thread, userId) === "owner" ? { blockedByOwner: blocked } : { blockedByVisitor: blocked } });
  });
  return threadDetail(id, userId);
}
