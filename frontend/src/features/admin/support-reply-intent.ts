// The only stored text is an explicitly submitted reply whose result is still
// unknown. Keep it scoped to the verified administrator and to this tab.
export type PendingSupportReply = { uid: string; requestId: string; content: string; createdAt: number };

const PREFIX = "btcbox.admin.support-pending.v1.";
const RETRY_WINDOW_MS = 24 * 60 * 60 * 1000;
const REQUEST_ID = /^[A-Za-z0-9_-]{16,100}$/;

export const supportReplyRetryExpired = (intent: PendingSupportReply) => (
  Date.now() - intent.createdAt > RETRY_WINDOW_MS || intent.createdAt > Date.now() + 60_000
);

export function loadSupportReplyIntents(storage: Storage, owner: string): PendingSupportReply[] {
  const raw = storage.getItem(PREFIX + encodeURIComponent(owner));
  if (raw === null) return [];
  const list: unknown = JSON.parse(raw);
  if (!Array.isArray(list)) throw new Error("Invalid support outbox");
  const seen = new Set<string>();
  for (const row of list) {
    if (!row || typeof row.uid !== "string" || !row.uid || row.uid.length > 128 || seen.has(row.uid) ||
      typeof row.requestId !== "string" || !REQUEST_ID.test(row.requestId) ||
      typeof row.content !== "string" || !row.content || row.content.length > 2000 || row.content.trim() !== row.content ||
      !Number.isSafeInteger(row.createdAt) || row.createdAt <= 0) throw new Error("Invalid support outbox");
    seen.add(row.uid);
  }
  return list;
}

export function saveSupportReplyIntents(storage: Storage, owner: string, list: PendingSupportReply[]) {
  const key = PREFIX + encodeURIComponent(owner);
  if (list.length) storage.setItem(key, JSON.stringify(list));
  else storage.removeItem(key);
}
