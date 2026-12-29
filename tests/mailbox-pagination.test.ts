import { createRequire } from "node:module";
import type { Prisma } from "@prisma/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { appendThreadPage, updateThreadInList } from "@/domain/threads";

const mock = vi.hoisted(() => ({
  $queryRaw: vi.fn(), $transaction: vi.fn(),
  thread: { findUnique: vi.fn(), update: vi.fn() }, message: { create: vi.fn(), count: vi.fn() },
  shop: { findMany: vi.fn(), findUnique: vi.fn() },
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/server/db", () => ({ prisma: mock }));
import { appendMessage, hasUnread, listThreads, markRead, threadDetail } from "@/lib/server/messaging";

// Exercise the real parameterized selection, predicates and pagination locally.
// Only PostgreSQL casts, clock and Date/boolean conversion need adapting for SQLite.
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
const cutoff = "2026-10-16T00:00:00.000Z";
const date = "2026-10-15T00:00:00.000Z";
const later = "2026-10-17T00:00:00.000Z";
let db: InstanceType<typeof DatabaseSync>;
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(`
    ATTACH DATABASE ':memory:' AS namiya_store;
    CREATE TABLE namiya_store.threads (
      id TEXT PRIMARY KEY, visitorId TEXT, shopOwnerId TEXT, visitorReadAt TEXT, ownerReadAt TEXT,
      shopId TEXT DEFAULT 'human-shop', updatedAt TEXT, generationStatus TEXT DEFAULT 'idle'
    );
    CREATE TABLE namiya_store.messages (
      threadId TEXT, role TEXT, createdAt TEXT, status TEXT DEFAULT 'completed', source TEXT DEFAULT 'human',
      seq INTEGER DEFAULT 1, leaseUntil TEXT
    );`);
  const insert = db.prepare("INSERT INTO namiya_store.threads (id,visitorId,shopOwnerId,visitorReadAt,ownerReadAt,updatedAt) VALUES (?,?,?,?,?,?)");
  const send = db.prepare("INSERT INTO namiya_store.messages (threadId,role,createdAt) VALUES (?,?,?)");
  for (let n = 1; n <= 101; n++) {
    const id = String(n).padStart(3, "0");
    insert.run(id, "writer", "owner", date, n === 1 ? null : date, date);
    send.run(id, "visitor", date);
  }
  vi.resetAllMocks();
  mock.shop.findMany.mockResolvedValue([]);
  mock.$queryRaw.mockImplementation(({ sql, values }: Prisma.Sql) => {
    const statement = sql.replace(/::uuid|::timestamp| AT TIME ZONE 'UTC'/g, "").replace("LOCALTIMESTAMP(3)", `'${cutoff}'`);
    const rows = db.prepare(statement).all(...values.map(value => value instanceof Date ? value.toISOString() : value));
    return rows.map((row: Record<string, string>) => ({
      ...row, unread: Boolean(row.unread), updatedAt: new Date(row.updatedAt), cursorActivity: new Date(row.cursorActivity), cursorCutoff: new Date(row.cursorCutoff),
    }));
  });
});
afterEach(() => db.close());

it.each([["owner", "inbox"], ["owner", "all"], ["writer", "sent"]])("pages %s / %s without losing the 101st thread to tied timestamps or late replies", async (user, box) => {
  let page = await listThreads(user, box);
  expect(page.threads).toHaveLength(25);
  expect(page.threads[0].id).toBe("101");
  expect(JSON.parse(Buffer.from(page.nextCursor!, "base64url").toString())).toMatchObject({ activity: date, cutoff });
  // An unread thread below page 1 receives another letter while we're browsing.
  db.prepare("INSERT INTO namiya_store.messages (threadId,role,createdAt) VALUES ('001','visitor',?)").run(later);
  db.prepare("UPDATE namiya_store.threads SET updatedAt = ? WHERE id = '001'").run(later);
  db.prepare("INSERT INTO namiya_store.threads (id,visitorId,shopOwnerId,updatedAt) VALUES ('102','writer','owner',?)").run(later);
  db.prepare("INSERT INTO namiya_store.messages (threadId,role,createdAt) VALUES ('102','visitor',?)").run(later);
  const pages = [page];
  while (page.nextCursor && pages.length < 6) {
    const next = await listThreads(user, box, page.nextCursor);
    pages.push(next);
    page = appendThreadPage(page, next);
  }
  expect(page.nextCursor).toBeNull();
  expect(pages.flatMap(item => item.threads)).toHaveLength(101);
  expect(page.threads).toHaveLength(101);
  expect(page.threads.at(-1)?.id).toBe("001");
  expect(appendThreadPage(page, pages[4])).toEqual(page);
  expect(JSON.stringify(page)).not.toContain("shopOwnerId");
});

it("applies unread before LIMIT, scopes each role and clears the badge only after reading", async () => {
  expect(await hasUnread("owner")).toBe(true);
  expect(await hasUnread("writer")).toBe(false);
  const page = await listThreads("owner", "inbox", null, "1");
  expect(page.threads.map(thread => thread.id)).toEqual(["001"]);
  expect((await listThreads("owner", "sent")).threads).toEqual([]);
  expect((await listThreads("stranger", "all")).threads).toEqual([]);
  const id = page.threads[0].id;
  const thread = {
    id, shopId: "human-shop", shopOwnerId: "owner", visitorId: "writer", ownerReadAt: null, updatedAt: new Date(date),
    messages: [{ id: "original", role: "visitor", seq: 1, body: "来信", status: "completed", createdAt: new Date(date) }],
  };
  mock.$transaction.mockImplementation(work => work(mock));
  mock.thread.findUnique.mockImplementation(({ where }) => where.id === id ? thread : null);
  mock.thread.update.mockImplementation(({ data }) => {
    Object.assign(thread, data);
    db.prepare("UPDATE namiya_store.threads SET ownerReadAt = ? WHERE id = ?").run(data.ownerReadAt.toISOString(), id);
  });
  mock.message.count.mockResolvedValue(0);
  mock.message.create.mockImplementation(({ data }) => {
    thread.messages.push({ ...data, id: "reply", createdAt: new Date(later) });
    db.prepare("INSERT INTO namiya_store.messages (threadId,role,createdAt) VALUES (?,?,?)").run(data.threadId, data.role, later);
  });
  const detail = await threadDetail(id, "owner");
  expect(detail.messages[0].body).toBe("来信");
  await markRead(id, "owner", detail.messages[0].id);
  const read = (await threadDetail(id, "owner")).thread;
  expect(read.unread).toBe(false);
  expect(updateThreadInList(page, read, true).threads).toHaveLength(0);
  expect(updateThreadInList(page, read, false).threads).toEqual([read]);
  expect(await hasUnread("owner")).toBe(false);
  expect((await listThreads("owner", "all", null, "1")).threads).toHaveLength(0);
  const continued = await appendMessage(id, "owner", { body: "这是回信", clientRequestId: "reply-request" });
  expect(continued.messages.at(-1)).toMatchObject({ body: "这是回信", seq: 2, role: "owner" });
  expect(await hasUnread("writer")).toBe(true);
  expect((await listThreads("writer", "sent", null, "1")).threads.map(thread => thread.id)).toEqual(["001"]);
});

it("rejects malformed and mismatched cursors and scopes every page to the signed-in account", async () => {
  const { nextCursor } = await listThreads("owner", "all");
  await expect(listThreads("owner", "sent", nextCursor)).rejects.toMatchObject({ status: 400 });
  await expect(listThreads("owner", "all", nextCursor, "1")).rejects.toMatchObject({ status: 400 });
  await expect(listThreads("owner", "all", "invalid")).rejects.toMatchObject({ status: 400 });
  await expect(listThreads("owner", "all", null, "bad")).rejects.toMatchObject({ status: 400 });
  expect((await listThreads("stranger", "all", nextCursor)).threads).toEqual([]);
});
