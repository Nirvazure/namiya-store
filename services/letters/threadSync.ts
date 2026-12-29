import { mergeThreadDetail, type ThreadDetail, type ThreadSummary } from "@/domain/threads";
import { api } from "@/services/api/client";

export function createThreadSync(id: string) {
  let current: ThreadDetail | undefined;
  let cursor = 0;
  let pendingRead = false;
  return {
    load: (signal: AbortSignal) => api<ThreadDetail>(`/api/threads/${id}?afterSeq=${cursor}`, { signal }),
    accept(value: ThreadDetail, visible: boolean, render: (detail: ThreadDetail) => void, onRead: (summary: ThreadSummary) => void) {
      if (value.thread.id !== id || (current && current.thread.updatedAt > value.thread.updatedAt)) return;
      const next = mergeThreadDetail(current, value);
      if (next !== current) {
        current = next;
        render(next);
      }
      const last = next.messages.at(-1);
      if (!visible || !last || last.seq <= cursor || pendingRead) return;
      if (!next.thread.unread) { cursor = last.seq; return; }
      pendingRead = true;
      // Keep the previous cursor on failure so the next poll retries the receipt.
      void api(`/api/threads/${id}/read`, {
        method: "POST", body: JSON.stringify({ throughMessageId: last.id }), signal: AbortSignal.timeout(15_000),
      }).then(() => {
        cursor = last.seq;
        onRead({ ...next.thread, unread: false });
      }).catch(() => {}).finally(() => { pendingRead = false; });
    },
  };
}
