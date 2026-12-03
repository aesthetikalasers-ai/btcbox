import { getMarkets, type MarketTicker } from "./api";

const POLL_INTERVAL_MS = 5_000;
const REQUEST_TIMEOUT_MS = 10_000;

/** Poll a public spot view while mounted; refresh on reconnect or tab return. */
export function startPublicMarketPolling(
  onSnapshot: (markets: MarketTicker[]) => void,
  onError: (error: unknown) => void,
): () => void {
  let stopped = false;
  let pending: AbortController | undefined;
  let timeoutId: number | undefined;

  const refresh = () => {
    if (stopped || pending) return;
    const controller = new AbortController();
    pending = controller;
    timeoutId = window.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    void getMarkets(controller.signal)
      .then((markets) => {
        if (!stopped) onSnapshot(markets);
      }, (error: unknown) => {
        if (!stopped) onError(error);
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
    window.removeEventListener("online", refresh);
    document.removeEventListener("visibilitychange", onVisibilityChange);
    pending?.abort();
  };
}
