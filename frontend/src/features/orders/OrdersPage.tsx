import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { ArrowUpRight, ClipboardList, RefreshCw } from "lucide-react";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "../../components/ui/card";
import { SubPageLayout } from "../../components/layout/SubPageLayout";
import { ApiError, getOrdersPage, type OrderRecord } from "../../lib/api";
import { useI18n, type Language } from "../../lib/i18n";

const dateLocales: Record<Language, string> = { en: "en-US", ja: "ja-JP", "zh-CN": "zh-CN", es: "es-ES", pt: "pt-PT", it: "it-IT", de: "de-DE" };

function formatDate(value: unknown, locale: string) {
  if (value === null || value === undefined || value === "") return "—";
  const date = new Date(String(value));
  return Number.isNaN(date.getTime()) ? String(value) : new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(date);
}

function display(value: unknown, fallback = "—") {
  if (value === null || value === undefined || value === "") return fallback;
  return String(value);
}

function statusVariant(status: string) {
  const value = status.toLowerCase();
  if (["filled", "completed", "success", "closed"].includes(value)) return "success" as const;
  if (["cancelled", "canceled", "rejected", "failed"].includes(value)) return "destructive" as const;
  if (["pending", "open", "partially_filled", "partially-filled", "processing", "review"].includes(value)) return "warning" as const;
  return "outline" as const;
}

/**
 * Displays the user's open orders and historical order records.
 * Supports switching between the open-order and full-history views.
 */
export function OrdersPage() {
  const { t, language } = useI18n();
  const dateLocale = dateLocales[language];
  const [openOnly, setOpenOnly] = useState(false);
  const [orders, setOrders] = useState<OrderRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [signedOut, setSignedOut] = useState(false);
  const openOnlyRef = useRef(openOnly);
  openOnlyRef.current = openOnly;
  const requestIdRef = useRef(0);
  const controllerRef = useRef<AbortController | null>(null);
  const signedOutRef = useRef(false);
  const expandedRef = useRef(false);

  async function load(openOnlyFilter = openOnlyRef.current) {
    expandedRef.current = false;
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    const requestId = ++requestIdRef.current;
    setLoading(true); setLoadingMore(false); setOrders([]); setNextCursor(null); setHasMore(false);
    setError(""); setSignedOut(false);
    try {
      const result = await getOrdersPage(null, controller.signal, openOnlyFilter);
      if (!controller.signal.aborted && requestId === requestIdRef.current) {
        signedOutRef.current = false;
        setOrders(result.orders); setNextCursor(result.next_cursor); setHasMore(result.has_more);
      }
    } catch (reason) {
      if (reason instanceof Error && reason.name === "AbortError") return;
      if (controller.signal.aborted || requestId !== requestIdRef.current) return;
      setOrders([]);
      if (reason instanceof ApiError && reason.code === "AUTH_REQUIRED") {
        signedOutRef.current = true;
        setSignedOut(true); setError("Sign in to view your order history.");
      } else setError(reason instanceof Error ? reason.message : "Order history is temporarily unavailable.");
    } finally {
      if (requestId === requestIdRef.current) { setLoading(false); controllerRef.current = null; }
    }
  }

  async function loadMore() {
    if (!hasMore || !nextCursor || loadingMore || loading) return;
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    const requestId = ++requestIdRef.current;
    setLoadingMore(true); setError("");
    try {
      const result = await getOrdersPage(nextCursor, controller.signal, openOnly);
      if (!controller.signal.aborted && requestId === requestIdRef.current) {
        expandedRef.current = true;
        setOrders(current => {
          const known = new Set(current.map(order => String(order.order_id ?? order.id ?? "")));
          return [...current, ...result.orders.filter(order => !known.has(String(order.order_id ?? order.id ?? "")))];
        });
        setNextCursor(result.next_cursor); setHasMore(result.has_more);
      }
    } catch (reason) {
      if (reason instanceof Error && reason.name === "AbortError") return;
      if (controller.signal.aborted || requestId !== requestIdRef.current) return;
      setError(reason instanceof Error ? reason.message : "Order history is temporarily unavailable.");
    } finally {
      if (requestId === requestIdRef.current) { setLoadingMore(false); controllerRef.current = null; }
    }
  }

  useEffect(() => {
    void load();
    const refreshWhenVisible = async () => {
      if (document.visibilityState !== "visible" || controllerRef.current || signedOutRef.current || expandedRef.current) return;
      const controller = new AbortController();
      controllerRef.current = controller;
      const requestId = ++requestIdRef.current;
      try {
        const result = await getOrdersPage(null, controller.signal, openOnlyRef.current);
        if (!controller.signal.aborted && requestId === requestIdRef.current) {
          setOrders(result.orders); setNextCursor(result.next_cursor); setHasMore(result.has_more); setError("");
        }
      } catch (reason) {
        if (!controller.signal.aborted && requestId === requestIdRef.current && reason instanceof ApiError && reason.code === "AUTH_REQUIRED") {
          signedOutRef.current = true; setSignedOut(true); setOrders([]); setError("Sign in to view your order history.");
        }
      } finally {
        if (requestId === requestIdRef.current) controllerRef.current = null;
      }
    };
    const timer = window.setInterval(refreshWhenVisible, 30_000);
    window.addEventListener("focus", refreshWhenVisible);
    document.addEventListener("visibilitychange", refreshWhenVisible);
    return () => {
      window.clearInterval(timer);
      requestIdRef.current += 1;
      controllerRef.current?.abort();
      window.removeEventListener("focus", refreshWhenVisible);
      document.removeEventListener("visibilitychange", refreshWhenVisible);
    };
  }, []);

  const visibleOrders = orders;

  return (
    <SubPageLayout
      title={t("Orders")}
      actions={
        <Button variant="ghost" size="sm" onClick={() => void load()} disabled={loading} aria-label={t("Refresh")} className="min-h-11 px-2.5">
          <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} />
        </Button>
      }
    >
      <div aria-busy={loading || loadingMore} className="bf-subpage-content tone-orders flex min-w-0 flex-col gap-4">

      {signedOut ? (
        <Card className="border-brand-border bg-brand-surface">
          <CardContent className="flex flex-wrap items-center justify-between gap-3 p-4">
            <p className="type-body-compact text-brand-text-muted">{t("Sign in to view your order history.")}</p>
            <Button asChild size="sm"><Link to="/login">{t("Sign in")} <ArrowUpRight className="ml-1 h-4 w-4" /></Link></Button>
          </CardContent>
        </Card>
      ) : error ? (
        <Card className="border-brand-danger/25 bg-brand-danger/[0.045]">
          <CardContent className="flex flex-wrap items-center justify-between gap-3 p-4">
            <p className="type-body-compact text-brand-danger" role="alert">{t(error)}</p>
          </CardContent>
        </Card>
      ) : null}

      <Card className="overflow-hidden border-brand-border bg-brand-surface ">
        <CardHeader className="border-b border-brand-border bg-brand-surface-2/50 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex min-w-0 items-center gap-3"><span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[var(--page-accent)]/10 text-[var(--page-accent)]"><ClipboardList className="h-5 w-5"/></span><CardTitle className="min-w-0">{t("Order history")}</CardTitle></div><div className="mt-3 flex flex-wrap gap-2 sm:mt-0"><Button variant={openOnly ? "default" : "outline"} size="sm" aria-pressed={openOnly} onClick={() => { setOpenOnly(true); void load(true); }}>{t("Open orders")}</Button><Button variant={!openOnly ? "default" : "outline"} size="sm" aria-pressed={!openOnly} onClick={() => { setOpenOnly(false); void load(false); }}>{t("Order history")}</Button></div>
        </CardHeader>
        <CardContent className="p-0">
          {loading ? (
            <div className="space-y-3 p-5" role="status" aria-live="polite">
              <div className="h-4 w-1/3 animate-pulse rounded bg-brand-surface-2" />
              <div className="h-12 animate-pulse rounded bg-brand-surface-2" />
              <div className="h-12 animate-pulse rounded bg-brand-surface-2" />
            </div>
          ) : visibleOrders.length === 0 && !error && !signedOut ? (
            <div className="flex flex-col items-center px-5 py-12 text-center">
              <ClipboardList className="mb-3 h-9 w-9 page-accent" />
              <p className="type-card-title text-brand-text">{t(signedOut ? "Sign in required" : error ? "Orders could not be loaded" : "No orders yet")}</p>
              <p className="type-body-compact mt-2 max-w-md text-brand-text-muted">{t(signedOut ? "Your private order history is available after you sign in." : error ? "Refresh after the account service is available. Your order records have not been changed." : "When you place an order, its status and details will appear here.")}</p>
            </div>
          ) : (
            <>
              <div className="grid gap-3 p-3 md:hidden">
                {visibleOrders.map((order, index) => {
                  const id = display(order.order_id ?? order.id, `#${index + 1}`);
                  const side = display(order.side);
                  return <Card key={id} className="border-brand-border bg-brand-surface-2/50  transition-all hover:border-brand-accent/30 hover:bg-brand-surface-2/80">
                    <CardContent className="space-y-3 p-4">
                      <div className="flex min-w-0 items-start justify-between gap-3">
                        <div className="min-w-0"><p className="font-semibold text-brand-text">{display(order.symbol)}</p><p className="mt-1 truncate font-mono text-[11px] text-brand-text-muted">{id}</p></div>
                        <div className="flex shrink-0 flex-wrap items-center justify-end gap-2"><Badge variant={side.toLowerCase() === "buy" ? "default" : "outline"}>{t(side)}</Badge><Badge className="whitespace-nowrap" variant={statusVariant(display(order.status, "unknown"))}>{t(display(order.status, "Unknown"))}</Badge></div>
                      </div>
                      <div className="grid grid-cols-2 gap-3">
                        <div className="rounded-lg bg-brand-surface p-3"><p className="type-meta text-brand-text-muted">{t("Price")}</p><p className="mt-1 break-all font-mono text-sm tabular-nums text-brand-text">{display(order.price)}</p></div>
                        <div className="rounded-lg bg-brand-surface p-3"><p className="type-meta text-brand-text-muted">{t("Quantity")}</p><p className="mt-1 break-all font-mono text-sm tabular-nums text-brand-text">{display(order.quantity ?? order.amount)}</p></div>
                      </div>
                      <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 border-t border-brand-border pt-2 text-xs"><span className="text-brand-text-muted">{t(display(order.type))}</span><span className="ml-auto min-w-0 text-right text-brand-text-muted">{formatDate(order.created_at, dateLocale)}</span></div>
                    </CardContent>
                  </Card>;
                })}
              </div>
              <div className="hidden custom-scrollbar overflow-x-auto md:block">
              <table className="w-full min-w-[760px] text-left text-sm">
                <thead className="border-y border-brand-border bg-brand-surface-2/90 text-[11px] uppercase tracking-[.12em] text-brand-text-muted">
                  <tr>{["Order", "Pair", "Side", "Type", "Price", "Quantity", "Status", "Created"].map((label) => <th key={label} className={`px-4 py-3 font-semibold ${label === "Price" || label === "Quantity" ? "text-right" : ""}`}>{t(label)}</th>)}</tr>
                </thead>
                <tbody>
                  {visibleOrders.map((order, index) => {
                    const id = display(order.order_id ?? order.id, `#${index + 1}`);
                    const side = display(order.side);
                    return <tr key={id} className="border-b border-brand-border/80 last:border-0 transition-colors hover:bg-brand-surface-hover">
                      <td className="max-w-[180px] truncate px-4 py-3 font-mono text-xs text-brand-text-secondary">{id}</td>
                      <td className="px-4 py-3 font-semibold text-brand-text">{display(order.symbol)}</td>
                      <td className="px-4 py-3"><span className={side.toLowerCase() === "buy" ? "text-profit" : side.toLowerCase() === "sell" ? "text-loss" : "text-brand-text-secondary"}>{t(side)}</span></td>
                      <td className="px-4 py-3 text-brand-text-secondary">{display(order.type)}</td>
                      <td className="px-4 py-3 text-right font-mono tabular-nums">{display(order.price)}</td>
                      <td className="px-4 py-3 text-right font-mono tabular-nums">{display(order.quantity ?? order.amount)}</td>
                      <td className="px-4 py-3"><Badge className="whitespace-nowrap" variant={statusVariant(display(order.status, "unknown"))}>{t(display(order.status, "Unknown"))}</Badge></td>
                      <td className="px-4 py-3 text-xs text-brand-text-muted">{formatDate(order.created_at, dateLocale)}</td>
                    </tr>;
                  })}
                </tbody>
              </table>
              </div>
              {hasMore && (
                <div className="flex justify-center border-t border-brand-border p-4">
                  <Button type="button" variant="outline" size="sm" onClick={() => void loadMore()} disabled={loadingMore}>
                    {t("Show more")}
                  </Button>
                </div>
              )}
            </>
          )}
        </CardContent>
      </Card>
      </div>
    </SubPageLayout>
  );
}
