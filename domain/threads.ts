export type GenerationStatus = "idle" | "pending" | "generating" | "failed";
export type ThreadSummary = {
  id: string;
  shopId: string;
  shopName: string;
  title: string;
  signature: string | null;
  viewerRole: "visitor" | "owner";
  isAi: boolean;
  unread: boolean;
  blocked: boolean;
  generationStatus: GenerationStatus;
  updatedAt: string;
};
export type ThreadMessage = {
  id: string;
  seq: number;
  role: "visitor" | "owner" | "system";
  body: string;
  createdAt: string;
  source: "human" | "openai";
};
export type ThreadDetail = { thread: ThreadSummary; messages: ThreadMessage[] };
export type ThreadListResponse = { threads: ThreadSummary[]; nextCursor: string | null };

export function appendThreadPage(current: ThreadListResponse, next: ThreadListResponse): ThreadListResponse {
  const threads = new Map(current.threads.map(thread => [thread.id, thread]));
  for (const thread of next.threads) {
    const existing = threads.get(thread.id);
    if (!existing || existing.updatedAt < thread.updatedAt) threads.set(thread.id, thread);
  }
  return { threads: [...threads.values()], nextCursor: next.nextCursor };
}

export function updateThreadInList(page: ThreadListResponse, summary: ThreadSummary, unreadOnly: boolean): ThreadListResponse {
  const index = page.threads.findIndex(item => item.id === summary.id);
  if (index < 0 || page.threads[index].updatedAt > summary.updatedAt) return page;
  const threads = [...page.threads];
  if (unreadOnly && !summary.unread) threads.splice(index, 1);
  else threads[index] = summary;
  return { ...page, threads };
}

// Completed messages are immutable. Polls can overlap a full response to send/generate.
export function mergeThreadDetail(previous: ThreadDetail | undefined, incoming: ThreadDetail): ThreadDetail {
  if (!previous || previous.thread.id !== incoming.thread.id) return incoming;
  if (incoming.thread.updatedAt < previous.thread.updatedAt) return previous;
  const last = previous.messages.at(-1)?.seq ?? 0;
  const added = incoming.messages.filter(message => message.seq > last);
  if (!added.length && incoming.thread.updatedAt === previous.thread.updatedAt &&
      incoming.thread.generationStatus === previous.thread.generationStatus &&
      incoming.thread.shopName === previous.thread.shopName && incoming.thread.blocked === previous.thread.blocked &&
      incoming.thread.unread === previous.thread.unread) return previous;
  return { thread: incoming.thread, messages: added.length ? previous.messages.concat(added) : previous.messages };
}
