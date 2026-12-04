import { ApiError, getMarkets, type MarketTicker } from "./api";

const POLL_INTERVAL_MS = 5_000;
const REQUEST_TIMEOUT_MS = 10_000;
const FIRST_RETRY_MS = 700;
const HANDOFF_MAX_AGE_MS = 8_000;

let handoff: MarketTicker[] | undefined;

/** Only a just-verified public snapshot can bridge a route change in this tab. */
function freshHandoff(now = Date.now()): MarketTicker[] | undefined {
  if (!handoff?.length || !handoff.every(row =>
    row.snapshotTs && now - row.snapshotTs * 1000 < HANDOFF_MAX_AGE_MS && row.snapshotTs * 1000 <= now
  )) return undefined;
  return handoff;
}

function isTransient(error: unknown): boolean {
  return error instanceof ApiError && (error.code === "NETWORK_ERROR" ||
    (error.code !== "MARKET_SNAPSHOT_STALE" && [500, 502, 503, 504].includes(error.status)));
}

/** Poll a public spot view while mounted; refresh on reconnect or tab return. */
export function startPublicMarketPolling(
  onSnapshot: (markets: MarketTicker[]) => void,
  onError: (error: unknown) => void,
): () => void {
  let stopped = false;
  let pending: AbortController | undefined;
  let timeoutId: number | undefined;
  let retryId: number | undefined;
  let initialAttempt = true;
  const recent = freshHandoff();
  if (recent) onSnapshot(recent);

  const refresh = () => {
    if (stopped || pending) return;
    window.clearTimeout(retryId);
    retryId = undefined;
    const first = initialAttempt;
    initialAttempt = false;
    const controller = new AbortController();
    pending = controller;
    timeoutId = window.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    void getMarkets(controller.signal)
      .then((markets) => {
        if (stopped) return;
        handoff = markets;
        onSnapshot(markets);
      }, (error: unknown) => {
        if (stopped) return;
        if (first && isTransient(error)) {
          retryId = window.setTimeout(refresh, FIRST_RETRY_MS);
          return;
        }
        // Do not hand a failed or expired snapshot to another page.
        handoff = undefined;
        onError(error);
      })
      .finally(() => {
        window.clearTimeout(timeoutId);
        pending = undefined;
      });
  };

  const onVisibilityChange = () => {
    if (document.visibilityState === "visible") refresh();
  };
  refresh();
  const intervalId = window.setInterval(refresh, POLL_INTERVAL_MS);
  window.addEventListener("online", refresh);
  document.addEventListener("visibilitychange", onVisibilityChange);

  return () => {
    stopped = true;
    window.clearInterval(intervalId);
    window.clearTimeout(timeoutId);
    window.clearTimeout(retryId);
    window.removeEventListener("online", refresh);
    document.removeEventListener("visibilitychange", onVisibilityChange);
    pending?.abort();
  };
}
