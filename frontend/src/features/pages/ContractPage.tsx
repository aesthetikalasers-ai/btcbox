import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { createPortal } from "react-dom";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogOverlay, DialogPortal, DialogTitle } from "@radix-ui/react-dialog";
import { AlertCircle, BarChart3, CheckCircle2, ChevronDown, Inbox, Minus, Plus, TrendingDown, TrendingUp, TriangleAlert } from "lucide-react";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "../../components/ui/card";
import { EmptyState } from "../../components/ui/empty-state";
import { TableSkeleton } from "../../components/ui/loading";
import { Select } from "../../components/ui/select";
import {
  ApiError,
  cancelPerpOrder,
  closePerpPosition,
  getAccount,
  getOrderBook,
  getPerpFundingHistory,
  getPerpMarkets,
  getPerpOpenOrders,
  getPerpOrderHistory,
  getPerpPositions,
  getPerpTrades,
  submitPerpOrder,
  type AccountBalance,
  type OrderBookSnapshot,
  type PerpMarket,
  type PerpOrder,
  type PerpOrderInput,
  type PerpPosition,
} from "../../lib/api";
import { useAuthDialog } from "../../lib/auth-dialog";
import { useAuth } from "../../lib/auth";
import { formatDecimalAmount, localeTags, useI18n } from "../../lib/i18n";
import { compareDecimalStrings, isDecimalMultipleOfStep, multiplyDecimalStrings } from "../../lib/decimal";
import { marginFromAllocation, marketQuantityFromMargin, marketReserveFactor, nonNegativeDecimal } from "../trade/perp-market-sizing";
import { formatBookSize } from "../../lib/format";
import { positionRiskMetrics, fromPerpPosition } from "../trade/PositionRiskPanel";
import { useMarketStreamEvent } from "../../lib/useMarketStreamEvent";
import { OrderBookDepth } from "../trade/OrderBookDepth";
import { aggregateLevels, precisionOptionsFor, type BookView, type DepthPrecision } from "../trade/TerminalOrderBook";
import { ChartDrawer } from "../trade/ChartDrawer";
import { KlinePanel } from "../trade/KlinePanel";
import { BottomOrderPanel, BottomPanelEmpty } from "../trade/BottomOrderPanel";
import { cn } from "../../lib/utils";
import { MobileLeveragePicker } from "../trade/MobileLeveragePicker";
import { MarketPickerDialog } from "../trade/MarketPickerDialog";
import { TradeProductNav } from "../trade/TradeProductNav";

type Tab = "positions" | "open" | "history" | "trades" | "funding";

const EM_DASH = "—";

const PENDING_PERP_ORDER = "We couldn't confirm whether this order was accepted. Check Open orders and Positions before placing another order.";
const INVALID_PERP_ORDER = "We couldn't verify your pending order. Check order history before placing another order.";

function readPendingPerpOrder(key: string, symbol: string): PerpOrderInput | null {
  const raw = window.sessionStorage.getItem(key);
  if (raw === null) return null;
  const value = JSON.parse(raw) as Partial<PerpOrderInput> | null;
  const decimal = (amount: unknown) => typeof amount === "string" && /^\d+(?:\.\d+)?$/.test(amount) && Number(amount) > 0 && Number.isFinite(Number(amount));
  if (!value || value.symbol !== symbol || (value.type !== "limit" && value.type !== "market") ||
      (value.side !== "buy" && value.side !== "sell") || !decimal(value.quantity) ||
      (value.type === "limit" ? !decimal(value.price) : value.price !== undefined) ||
      typeof value.leverage !== "number" || !Number.isInteger(value.leverage) || value.leverage < 1 ||
      typeof value.reduceOnly !== "boolean" || typeof value.closePosition !== "boolean" ||
      typeof value.clientOrderId !== "string" || !/^[A-Za-z0-9_-]{16,100}$/.test(value.clientOrderId)) {
    throw new Error("Invalid saved perpetual request");
  }
  return value as PerpOrderInput;
}

/**
 * Decimal-safe arithmetic helpers. JavaScript binary floating point makes
 * `0.1 + 0.2 === 0.30000000000000004`; for financial math (price × quantity,
 * percentage allocations, margin) we round to a sane number of decimals after
 * each operation so the UI never renders `0.30000000000000004`-style artefacts.
 */
function roundTo(value: number, decimals = 8): number {
  if (!Number.isFinite(value)) return value;
  const factor = 10 ** decimals;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

/** Multiply two decimals with fixed-point precision (fixes 0.1 * 0.2 drift). */
function mul(a: number, b: number): number {
  const aDec = (String(a).split(".")[1] || "").length;
  const bDec = (String(b).split(".")[1] || "").length;
  const factor = 10 ** Math.max(aDec, bDec);
  return (Math.round(a * factor) * Math.round(b * factor)) / factor ** 2;
}

/** Safe division that never returns Infinity/NaN. */
function div(a: number, b: number): number {
  if (!Number.isFinite(b) || b === 0) return 0;
  return a / b;
}

/**
 * Sanitise a decimal input string: strips anything that is not a digit or a
 * single decimal point, collapses extra dots, and clamps the fractional digits
 * to the market's precision (price_tick / quantity_step). Used on every
 * keystroke so invalid characters never enter state.
 */
function sanitizeDecimal(raw: string, maxDecimals: number): string {
  let value = raw.replace(/[^0-9.]/g, "");
  const firstDot = value.indexOf(".");
  if (firstDot !== -1) {
    value = value.slice(0, firstDot + 1) + value.slice(firstDot + 1).replace(/\./g, "");
  }
  if (maxDecimals >= 0) {
    const dot = value.indexOf(".");
    if (dot !== -1) value = value.slice(0, dot + 1 + maxDecimals);
  }
  return value;
}

/** Number of decimal places implied by a tick/step string, e.g. "0.01" -> 2. */
function decimalsFromTick(tick: string | number | null | undefined): number {
  const num = Number(tick);
  if (!Number.isFinite(num) || num <= 0) return -1; // -1 = no limit
  const str = String(tick);
  const dot = str.indexOf(".");
  return dot === -1 ? 0 : str.length - dot - 1;
}

/** Locale-aware numeric display; always renders an em dash instead of a fake zero. */
function money(value: number | string | null | undefined, locale: string, digits = 4) {
  if (value === undefined || value === null || value === "") return EM_DASH;
  const num = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(num)) return EM_DASH;
  return num.toLocaleString(locale, { maximumFractionDigits: digits });
}

/** Signed PnL: explicit + / - prefix (colour-blind safe) plus a semantic colour class. */
function pnl(value: number | string | null | undefined, locale: string, digits = 4) {
  const num = typeof value === "number" ? value : Number(value);
  if (value === undefined || value === null || value === "" || !Number.isFinite(num)) {
    return { text: EM_DASH, className: "text-brand-text-muted" };
  }
  if (num > 0) return { text: `+${money(num, locale, digits)}`, className: "text-profit" };
  if (num < 0) return { text: money(num, locale, digits), className: "text-loss" };
  return { text: money(num, locale, digits), className: "text-brand-text-muted" };
}

// These are read-only text markers, not touch targets. Leave controls and desktop badges intact.
const COMPACT_MOBILE_BADGE = "max-xl:min-h-0 max-xl:rounded-sm max-xl:px-[3px] max-xl:py-px max-xl:leading-[12px]";

function sideBadge(side: string, t: (value: string) => string) {
  const long = side === "buy" || side === "long";
  return (
    <Badge variant="outline" className={cn(long ? "border-brand-success/30 bg-brand-success/10 font-bold text-brand-success" : "border-brand-danger/30 bg-brand-danger/10 font-bold text-brand-danger", COMPACT_MOBILE_BADGE, "max-xl:text-[10px]")}>
      {long ? t("Long") : t("Short")}
    </Badge>
  );
}


export function ContractPage() {
  const { t, language } = useI18n();
  const { status } = useAuth();
  const { openAuthDialog } = useAuthDialog();
  const locale = localeTags[language];
  const [markets, setMarkets] = useState<PerpMarket[]>([]);
  const [marketsLoading, setMarketsLoading] = useState(true);
  const [marketsError, setMarketsError] = useState("");
  const [marketsFallback, setMarketsFallback] = useState(false);
  const [symbol, setSymbol] = useState("");
  const [orderType, setOrderType] = useState<"market" | "limit">("limit");
  const [side, setSide] = useState<"buy" | "sell">("buy");
  const [price, setPrice] = useState("");
  const [quantity, setQuantity] = useState("");
  const [reduceOnly, setReduceOnly] = useState(false);
  const [closePosition, setClosePosition] = useState(false);
  const [leveragePills, setLeveragePills] = useState<number>(10);
  const [busy, setBusy] = useState(false);
  const orderLock = useRef(false);
  const [savedOrder, setSavedOrder] = useState<{ key: string; intent: PerpOrderInput | null; invalid?: boolean } | null>(null);
  const [actionBusy, setActionBusy] = useState(false);
  const [actionRefresh, setActionRefresh] = useState(0);
  const actionLock = useRef(false);
  const [actionFeedback, setActionFeedback] = useState<{ message: string; kind: "status" | "alert" } | null>(null);
  const [accountUid, setAccountUid] = useState("");
  const [submitError, setSubmitError] = useState("");
  /** Idempotency key of the last unconfirmed request, shown only on demand. */
  const [submitFailure, setSubmitFailure] = useState<{ reference: string } | null>(null);
  const [submitOk, setSubmitOk] = useState("");
  const [positions, setPositions] = useState<PerpPosition[]>([]);
  const [positionsOwner, setPositionsOwner] = useState("");
  const [positionsLoading, setPositionsLoading] = useState(false);
  const [positionsError, setPositionsError] = useState("");
  const [openOrders, setOpenOrders] = useState<PerpOrder[]>([]);
  const [orderHistory, setOrderHistory] = useState<PerpOrder[]>([]);
  const [ordersError, setOrdersError] = useState("");
  const [historyError, setHistoryError] = useState("");
  const [trades, setTrades] = useState<Array<{ trade_id: string; side: string; price: number | string; quantity: number | string; created_at?: string }>>([]);
  const [funding, setFunding] = useState<Array<{ funding_at: string; funding_rate: number | string | null; payment?: number | string; mark_price?: number | string | null }>>([]);
  const [tabLoading, setTabLoading] = useState(false);
  const [tabError, setTabError] = useState("");
  const [tab, setTab] = useState<Tab>("open");
  const [reload, setReload] = useState(0);
  const [mobileSegTab, setMobileSegTab] = useState<"positions" | "open" | "history">("positions");
  const [mobileTabsExpanded, setMobileTabsExpanded] = useState(true);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [chartDock, setChartDock] = useState<HTMLElement | null>(null);
  useEffect(() => setChartDock(document.getElementById("perpetual-chart-dock")), []);
  // 交易对选择弹窗：深色抽屉，遍历 markets，支持搜索。
  const [symbolPickerOpen, setSymbolPickerOpen] = useState(false);
  // 移动端盘口深度聚合精度（点击在可用档位间循环切换）。
  const [depthStep, setDepthStep] = useState<DepthPrecision | null>(null);
  const [depthView, setDepthView] = useState<BookView>("both");
  const [mobileSideTab, setMobileSideTab] = useState<"open" | "close">("open");
  const [mobileLeverage, setMobileLeverage] = useState(1);
  const [mobileQuantity, setMobileQuantity] = useState("");
  const [mobilePercent, setMobilePercent] = useState(0);
  const [marginInput, setMarginInput] = useState("");
  // Countdown to the next funding settlement. It is shown only when the
  // backend provides an actual `next_funding_at`; the UI never invents a
  // funding schedule or substitutes the funding-rate cap for the current rate.
  const [fundingCountdown, setFundingCountdown] = useState("");
  // Available USDT balance (free margin) for the compact mobile order form. Fetched
  // from the account endpoint so the "available" and "openable" figures track the
  // real wallet instead of hard-coded placeholders. In demo preview this resolves
  // to the synthetic demo account.
  const [availableUsdt, setAvailableUsdt] = useState<string | null>(null);

  const selectedMarket = useMemo(() => markets.find((m) => m.symbol === symbol) ?? markets[0], [markets, symbol]);
  const maxLeverage = selectedMarket?.max_leverage ?? 1;
  const effectiveLeverage = Math.min(leveragePills, maxLeverage);
  const mobileMaxLeverage = Number.isInteger(maxLeverage) && maxLeverage >= 1 ? maxLeverage : 1;
  const effectiveMobileLeverage = Math.min(mobileLeverage, mobileMaxLeverage);
  useEffect(() => {
    if (selectedMarket) setMobileLeverage((current) => Math.min(current, mobileMaxLeverage));
  }, [selectedMarket, mobileMaxLeverage]);
  const markPrice = selectedMarket?.mark_price ?? null;
  const indexPrice = selectedMarket?.index_price ?? null;
  const validMarkPrice = markPrice !== null && Number(markPrice) > 0 ? Number(markPrice) : null;
  const validIndexPrice = indexPrice !== null && Number(indexPrice) > 0 ? Number(indexPrice) : null;
  const depthMid = validMarkPrice ?? validIndexPrice ?? undefined;
  /**
   * Bucket sizes this contract's price can actually resolve. A fixed 0.001 ladder
   * merges the distinct levels of a 0.15 market into one row (printing 0.15 three
   * times), while a 0.01 ladder on BTC keeps a needless cent. The ladder follows
   * the mark price and the user's choice survives while it is still valid.
   */
  const depthOptions = useMemo<DepthPrecision[]>(() => precisionOptionsFor(depthMid), [depthMid]);
  const effectiveDepthStep: DepthPrecision = depthStep && depthOptions.includes(depthStep)
    ? depthStep : depthMid && depthMid >= 10 && depthOptions.includes("0.01") ? "0.01" : depthOptions[0];

  // The compact book used to print an "≈ $" line under the mid price. The
  // contract is already quoted in USDT, so the line repeated the same price scale
  // at a lower precision and pushed the depth ladder down. The mid price and the
  // spread are the reference; no second dollar figure is shown.

  /**
   * Contract quantity precision, derived from the market's `quantity_step`.
   * Hoisted above every consumer (the margin/percent handlers and the two
   * quantity inputs) so a handler invoked before this line still resolves.
   */
  const usesMarketLot = orderType === "market" && !reduceOnly && !closePosition;
  const selectedQuantityStep = usesMarketLot ? selectedMarket?.market_quantity_step ?? selectedMarket?.quantity_step : selectedMarket?.quantity_step;
  const selectedMinQuantity = usesMarketLot ? selectedMarket?.market_min_quantity ?? selectedMarket?.min_quantity : selectedMarket?.min_quantity;
  const quantityDecimals = decimalsFromTick(selectedQuantityStep);
  const mobileMarketOpen = orderType === "market" && mobileSideTab === "open";
  const mobileLotStep = nonNegativeDecimal(mobileMarketOpen
    ? selectedMarket?.market_quantity_step ?? selectedMarket?.quantity_step : selectedMarket?.quantity_step);
  const mobileMark = !markPrice || selectedMarket?.mark_price_status === "stale"
    || selectedMarket?.mark_price_status === "unavailable" || selectedMarket?.mark_price_status === "bootstrap"
    ? null : nonNegativeDecimal(markPrice);
  const mobileReserveFactor = marketReserveFactor(effectiveMobileLeverage, nonNegativeDecimal(selectedMarket?.taker_fee_rate));
  const mobileQuoteReady = Boolean(mobileMark && Number(mobileMark) > 0 && mobileLotStep &&
    Number(mobileLotStep) > 0 && mobileReserveFactor && (selectedMarket?.status === "trading" || selectedMarket?.status === "open_only"));
  const mobileMarketQuantity = mobileMarketOpen && mobileQuoteReady && mobileMark && mobileLotStep
    ? marketQuantityFromMargin(marginInput, effectiveMobileLeverage, mobileMark, mobileLotStep) : "";

  useEffect(() => {
    setMarginInput("");
    setMobileQuantity("");
    setMobilePercent(0);
  }, [selectedMarket?.symbol]);

  // Perpetual price display uses a validated mark, then the validated index
  // during bootstrap. It never substitutes spot ticker data.
  const baseAsset = selectedMarket?.base_asset ?? (symbol ? symbol.replace(/USDT$/i, "") : "BTC");
  const contractMarkPrice = validMarkPrice;
  // Show the independently validated index when the executable mark is not ready.
  // Never substitute a spot ticker or label an index snapshot as a mark price.
  const displayPrice = contractMarkPrice ?? validIndexPrice;
  const displayPriceLabel = contractMarkPrice !== null ? t("Mark price") : t("Index price");
  const displayChg = null;

  // The contract page currently has no contract-specific depth endpoint. This is
  // explicitly displayed as underlying spot reference depth, never execution depth.
  // NOTE: the base asset can be as short as 2 characters ("BTCUSDT"), so the
  // quantifier must not require five — `{5,20}` silently rejected every normal
  // pair and left the order book permanently on "waiting".
  const streamSymbol = /^[A-Z0-9]{2,20}USDT$/.test(symbol) ? symbol : "";
  const liveDepth = useMarketStreamEvent<{ bids: [string, string][]; asks: [string, string][] }>({
    channel: "depth",
    symbol: streamSymbol,
    enabled: streamSymbol !== "",
    parse: (payload) => {
      const b = payload as { ok?: boolean; bids?: unknown; asks?: unknown } | null;
      if (!b || b.ok !== true || !Array.isArray(b.bids) || !Array.isArray(b.asks)) return null;
      const norm = (rows: unknown[]): [string, string][] => rows
        .filter((row): row is [string | number, string | number] => Array.isArray(row) && row.length >= 2 && Number(row[0]) > 0 && Number(row[1]) > 0)
        .map((row) => [String(row[0]), String(row[1])]);
      const bids = norm(b.bids);
      const asks = norm(b.asks);
      return bids.length && asks.length ? { bids, asks } : null;
    },
  });

  const fundingRateCapPct = selectedMarket?.funding_rate_cap !== undefined && selectedMarket.funding_rate_cap !== null
    ? `≤ ${(Number(selectedMarket.funding_rate_cap) * 100).toFixed(4)}%`
    : EM_DASH;

  // Polled depth snapshot. The SSE stream is the primary path, but a blocked or
  // provider-starved stream must not leave the panel empty: the desktop book used
  // to sit on "待機中…" forever while `/api/depth` was answering normally. Same
  // 1.5 s cadence and 90 s staleness guard as the spot terminal, so both pages
  // agree on freshness and a stale book is never painted as live.
  const [depthSnapshot, setDepthSnapshot] = useState<OrderBookSnapshot | null>(null);
  useEffect(() => {
    if (!streamSymbol) { setDepthSnapshot(null); return; }
    let cancelled = false;
    let inFlight = false;
    let active: AbortController | null = null;
    const load = () => {
      if (cancelled || inFlight) return;
      inFlight = true;
      const controller = new AbortController();
      active = controller;
      const timeoutId = window.setTimeout(() => controller.abort(), 10000);
      getOrderBook(streamSymbol, controller.signal)
        .then((snapshot) => { if (!cancelled) setDepthSnapshot(snapshot); })
        .catch(() => { /* keep the last snapshot; staleness is judged on snapshotTs */ })
        .finally(() => { window.clearTimeout(timeoutId); inFlight = false; });
    };
    setDepthSnapshot(null);
    load();
    const timer = window.setInterval(load, 1500);
    return () => { cancelled = true; active?.abort(); window.clearInterval(timer); };
  }, [streamSymbol]);

  const depthSnapshotStale = !!depthSnapshot
    && (!depthSnapshot.snapshotTs || Date.now() - depthSnapshot.snapshotTs * 1000 > 90_000);
  // Streamed frames win; the polled snapshot is the fallback until the stream
  // delivers one. Both paths carry real provider levels — nothing is synthesised.
  const streamDepthFresh = liveDepth.updatedAt !== null
    && Date.now() - liveDepth.updatedAt <= 90_000;
  const displayBook: { bids: [string, string][]; asks: [string, string][] } | null =
    streamDepthFresh ? liveDepth.data : (depthSnapshotStale ? null : depthSnapshot ?? null);

  const mobileDepthBook = displayBook;

  // Buy/sell depth ratio for the mobile order book footer (Binance-style split bar).
  // Pure presentation; never used for order sizing.
  const depthRatio = useMemo(() => {
    const book = mobileDepthBook;
    if (!book) return null;
    const bidTotal = book.bids.reduce((sum, [, qty]) => sum + Number(qty || 0), 0);
    const askTotal = book.asks.reduce((sum, [, qty]) => sum + Number(qty || 0), 0);
    const total = bidTotal + askTotal;
    if (!Number.isFinite(total) || total <= 0) return null;
    const bidPct = (bidTotal / total) * 100;
    return { bidPct: Math.min(100, Math.max(0, bidPct)), askPct: 100 - Math.min(100, Math.max(0, bidPct)) };
  }, [mobileDepthBook]);

  useEffect(() => {
    if (leveragePills > maxLeverage) setLeveragePills(maxLeverage);
  }, [maxLeverage, leveragePills]);

  useEffect(() => {
    const controller = new AbortController();
    setMarketsLoading(true);
    setMarketsError("");
    getPerpMarkets(controller.signal)
      .then((rows) => {
        if (controller.signal.aborted) return;
        setMarkets(rows);
        setMarketsFallback(false);
        setSymbol((current) => (rows.some((m) => m.symbol === current) ? current : rows[0]?.symbol ?? ""));
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        // Never replace an unavailable live contract catalogue with synthetic
        // markets. An empty catalogue keeps order entry closed until the
        // backend returns real, enabled markets again.
        setMarkets([]);
        setSymbol("");
        setMarketsFallback(true);
        setMarketsError(t("Perpetual market data is temporarily unavailable."));
      })
      .finally(() => { if (!controller.signal.aborted) setMarketsLoading(false); });
    return () => controller.abort();
  }, [reload, t]);

  // Resolve the USDT free balance for the mobile order entry's "available" row.
  // Works for both live accounts and the demo preview (getAccount returns the
  // synthetic demo account when DEMO_PREVIEW_ACTIVE is set). Never blocks the
  // rest of the terminal: on failure we keep the previous value / show a dash.
  useEffect(() => {
    if (status !== "authenticated") {
      setAccountUid("");
      setAvailableUsdt(null);
      setActionFeedback(null);
      return;
    }
    const controller = new AbortController();
    getAccount(controller.signal)
      .then((snapshot) => {
        if (controller.signal.aborted) return;
        setAccountUid(snapshot.uid || "");
        const usdt: AccountBalance | undefined = snapshot.balances?.USDT;
        setAvailableUsdt(nonNegativeDecimal(usdt?.free));
      })
      .catch(() => {
        if (!controller.signal.aborted) { setAccountUid(""); setAvailableUsdt(null); }
      });
    return () => controller.abort();
  }, [status, reload, actionRefresh]);

  // Countdown is shown only when the backend supplies the actual next funding time.
  useEffect(() => {
    const target = selectedMarket?.next_funding_at
      ? new Date(selectedMarket.next_funding_at).getTime()
      : null;
    if (target === null || !Number.isFinite(target)) {
      setFundingCountdown("");
      return;
    }
    const fmt = (ms: number) => {
      if (ms <= 0) return "00:00:00";
      const total = Math.floor(ms / 1000);
      const h = Math.floor(total / 3600);
      const m = Math.floor((total % 3600) / 60);
      const s = total % 60;
      const pad = (n: number) => String(n).padStart(2, "0");
      return `${pad(h)}:${pad(m)}:${pad(s)}`;
    };
    const tick = () => setFundingCountdown(fmt(target - Date.now()));
    tick();
    const id = window.setInterval(tick, 1000);
    return () => window.clearInterval(id);
  }, [selectedMarket]);

  useEffect(() => {
    if (status !== "authenticated" || !accountUid) {
      setPositionsOwner("");
      setPositions([]);
      setOpenOrders([]);
      setOrderHistory([]);
      setPositionsError("");
      setOrdersError("");
      setHistoryError("");
      setPositionsLoading(false);
      return;
    }
    const controller = new AbortController();
    setPositionsLoading(true);
    setPositionsOwner("");
    setPositionsError("");
    setOrdersError("");
    setHistoryError("");
    getPerpPositions(controller.signal)
      .then((rows) => { if (!controller.signal.aborted) { setPositions(rows); setPositionsOwner(accountUid); } })
      .catch((reason: unknown) => {
        if (controller.signal.aborted) return;
        setPositions([]);
        setPositionsError(t("Unable to load positions. Refresh to try again."));
      })
      .finally(() => { if (!controller.signal.aborted) setPositionsLoading(false); });
    getPerpOpenOrders(controller.signal).then((rows) => { if (!controller.signal.aborted) setOpenOrders(rows); }).catch(() => {
      if (!controller.signal.aborted) { setOpenOrders([]); setOrdersError(t("Unable to load open orders. Refresh to try again.")); }
    });
    getPerpOrderHistory(controller.signal).then((rows) => { if (!controller.signal.aborted) setOrderHistory(rows); }).catch(() => {
      if (!controller.signal.aborted) { setOrderHistory([]); setHistoryError(t("Unable to load order history. Refresh to try again.")); }
    });
    return () => controller.abort();
  }, [status, accountUid, reload, actionRefresh, submitOk, t]);

  useEffect(() => {
    if (status !== "authenticated" || !symbol || (tab !== "trades" && tab !== "funding")) return;
    const controller = new AbortController();
    setTabLoading(true);
    setTabError("");
    if (tab === "trades") {
      getPerpTrades(symbol, controller.signal).then((rows) => { if (!controller.signal.aborted) setTrades(rows); }).catch(() => { if (!controller.signal.aborted) { setTrades([]); setTabError(t("Unable to load trade history. Refresh to try again.")); } })
        .finally(() => { if (!controller.signal.aborted) setTabLoading(false); });
    } else {
      getPerpFundingHistory(symbol, controller.signal).then((rows) => { if (!controller.signal.aborted) setFunding(rows); }).catch(() => { if (!controller.signal.aborted) { setFunding([]); setTabError(t("Unable to load funding history. Refresh to try again.")); } })
        .finally(() => { if (!controller.signal.aborted) setTabLoading(false); });
    }
    return () => controller.abort();
  }, [status, symbol, tab, reload]);


  const estimatedMargin = useMemo(() => {
    const qty = Number(quantity);
    const px = orderType === "limit" ? Number(price) : Number(markPrice ?? NaN);
    if (!Number.isFinite(qty) || qty <= 0 || !Number.isFinite(px) || px <= 0 || effectiveLeverage < 1) return null;
    return roundTo(div(mul(px, qty), effectiveLeverage), 2);
  }, [quantity, price, orderType, markPrice, effectiveLeverage]);

  const mobileLimitMargin = Number(mobileQuantity) > 0 && Number(price) > 0 && effectiveMobileLeverage > 0
    ? roundTo(div(mul(Number(price), Number(mobileQuantity)), effectiveMobileLeverage), 2) : null;

  // Maximum openable contract quantity at the current leverage: available USDT ×
  // leverage / entry price. Pure display for the mobile "openable" row — the
  // actual order still goes through server-side margin checks.
  const openableQty = useMemo(() => {
    if (availableUsdt === null || Number(availableUsdt) <= 0) return null;
    const px = Number(markPrice ?? NaN);
    if (!Number.isFinite(px) || px <= 0 || effectiveMobileLeverage < 1) return null;
    return roundTo(div(mul(Number(availableUsdt), effectiveMobileLeverage), px), 6);
  }, [availableUsdt, markPrice, effectiveMobileLeverage]);

  const applyMarketAllocation = (pct: number) => {
    if (availableUsdt === null || !mobileReserveFactor) return;
    const amount = marginFromAllocation(availableUsdt, pct, mobileReserveFactor);
    setMarginInput(amount === "0" ? "" : amount);
    setSubmitError("");
    setSubmitOk("");
  };
  const mobileAllocation = availableUsdt && Number(availableUsdt) > 0 && mobileReserveFactor
    ? Math.min(100, Math.round(Number(marginInput) * Number(mobileReserveFactor) / Number(availableUsdt) * 100)) || 0
    : 0;

  // Keep the existing percentage presets for the mobile limit form.
  const applyMarginPercent = (pct: number) => {
    if (availableUsdt === null || !mobileMark || Number(availableUsdt) <= 0) return;
    setMobilePercent(pct);
    const margin = roundTo(mul(Number(availableUsdt), pct / 100), 2);
    const qty = div(mul(margin, effectiveMobileLeverage), Number(mobileMark));
    setMobileQuantity(qty > 0 ? qty.toFixed(decimalsFromTick(mobileLotStep)) : "");
  };

  const orderStorageKey = status === "authenticated" && accountUid && selectedMarket
    ? `btcbox.perp.order.v1.${encodeURIComponent(accountUid)}.${selectedMarket.symbol}` : "";
  const currentSavedOrder = orderStorageKey && savedOrder?.key === orderStorageKey ? savedOrder : null;

  useEffect(() => {
    if (!orderStorageKey || !selectedMarket?.symbol) return;
    setSubmitError("");
    setSubmitOk("");
    setSubmitFailure(null);
    try {
      setSavedOrder({ key: orderStorageKey, intent: readPendingPerpOrder(orderStorageKey, selectedMarket.symbol) });
    } catch {
      setSavedOrder({ key: orderStorageKey, intent: null, invalid: true });
    }
  }, [orderStorageKey, selectedMarket?.symbol]);

  async function sendPerpOrder(intent: PerpOrderInput, key: string, retry: boolean) {
    if (status !== "authenticated" || actionLock.current || orderLock.current || marketsFallback) return;
    orderLock.current = true;
    setBusy(true);
    setSubmitError("");
    setSubmitOk("");
    setSubmitFailure(null);
    try {
      if (!retry) {
        try {
          window.sessionStorage.setItem(key, JSON.stringify(intent));
        } catch {
          setSubmitError(t("This browser cannot safely save the order request. No order was sent."));
          return;
        }
      }
      setSavedOrder({ key, intent });
      let result: Awaited<ReturnType<typeof submitPerpOrder>>;
      try {
        result = await submitPerpOrder(intent);
        if (!result.order_id.trim()) throw new Error("Missing order identifier");
      } catch (reason: unknown) {
        const rejected = reason instanceof ApiError &&
          (reason.status === 400 || reason.status === 401 || reason.status === 403 || reason.code === "PERPETUAL_ENGINE_UNAVAILABLE");
        if (!retry && rejected) {
          clearSavedOrder(key);
          setSubmitError(t("The order was rejected. Check the price, quantity, margin and position mode, then submit again."));
          setSubmitFailure({ reference: intent.clientOrderId });
        }
        // Unknown outcomes and refused retries retain the original complete
        // request. The panel shows the wait state and provides explicit retry.
        return;
      }
      clearSavedOrder(key);
      setSubmitOk(`${t("Order submitted")} — ${result.order_id.slice(0, 12)}`);
      setQuantity("");
      setMobileQuantity("");
      setMarginInput("");
      setAvailableUsdt(null);
      setMobilePercent(0);
      setReload((n) => n + 1);
    } finally {
      orderLock.current = false;
      setBusy(false);
    }
  }

  function clearSavedOrder(key: string) {
    try {
      window.sessionStorage.removeItem(key);
      setSavedOrder((current) => current?.key === key ? { key, intent: null } : current);
    } catch {
      // A saved key that could not be removed remains safe to replay.
    }
  }

  async function submitOrder(event: FormEvent<HTMLFormElement>, mobile = false) {
    event.preventDefault();
    if (status !== "authenticated" || !selectedMarket || !orderStorageKey || orderLock.current || actionLock.current) return;
    try {
      // Re-read before sending; a restored unresolved order must never be
      // replaced just because React has not finished rendering its panel.
      const prior = readPendingPerpOrder(orderStorageKey, selectedMarket.symbol);
      if (prior) { setSavedOrder({ key: orderStorageKey, intent: prior }); return; }
    } catch {
      setSavedOrder({ key: orderStorageKey, intent: null, invalid: true });
      return;
    }
    const submitter = (event.nativeEvent as SubmitEvent).submitter;
    const clickedSide = submitter instanceof HTMLButtonElement ? submitter.value : "";
    const requestedSide = clickedSide === "buy" || clickedSide === "sell" ? clickedSide : side;
    if (marketsFallback) { setSubmitError(t("Live perpetual market data is unavailable. No order was sent.")); return; }
    setSubmitError("");
    setSubmitOk("");
    if (orderType === "limit" && (!price || Number(price) <= 0)) { setSubmitError(t("Enter a valid price.")); return; }
    const amountBased = mobile && mobileMarketOpen;
    const reducing = mobile ? mobileSideTab === "close" : reduceOnly;
    // The server expands closePosition=true to the entire locked position.
    // Mobile takes a quantity; it must send reduce-only, never close-all.
    const closeAll = !mobile && closePosition;
    if (amountBased && clickedSide !== "buy" && clickedSide !== "sell") return;
    if (amountBased && !mobileQuoteReady) {
      setSubmitError(t("Live perpetual market data is unavailable. No order was sent."));
      return;
    }
    const orderQuantity = (amountBased ? mobileMarketQuantity : mobile ? mobileQuantity : quantity)
      .trim().replace(/^\./, "0.").replace(/\.$/, "");
    if (compareDecimalStrings(orderQuantity, "0") !== 1) {
      setSubmitError(t(amountBased && Number(marginInput) > 0 ? "Quantity is below the market minimum." :
        amountBased ? "Enter a valid amount." : "Enter a valid quantity."));
      return;
    }
    const minQuantity = nonNegativeDecimal(mobile
      ? amountBased ? selectedMarket.market_min_quantity ?? selectedMarket.min_quantity : selectedMarket.min_quantity
      : selectedMinQuantity);
    if (!closeAll && minQuantity && compareDecimalStrings(orderQuantity, minQuantity) === -1) {
      setSubmitError(t("Quantity is below the market minimum."));
      return;
    }
    if (mobile && (!mobileLotStep || !isDecimalMultipleOfStep(orderQuantity, mobileLotStep))) {
      setSubmitError(t("Enter a valid quantity."));
      return;
    }
    const max = nonNegativeDecimal(amountBased ? selectedMarket.market_max_quantity : selectedMarket.max_quantity);
    if (mobile && max && compareDecimalStrings(orderQuantity, max) === 1) {
      setSubmitError(t("Quantity is above the market maximum."));
      return;
    }
    if (mobile && reducing && !canCloseMobile(requestedSide, orderQuantity)) {
      setSubmitError(t("Enter a valid quantity."));
      return;
    }
    const minNotional = nonNegativeDecimal(selectedMarket.min_notional);
    const referencePrice = orderType === "limit" ? price.replace(/^\./, "0.").replace(/\.$/, "") : nonNegativeDecimal(markPrice);
    const notional = referencePrice && multiplyDecimalStrings(referencePrice, orderQuantity);
    if (!reducing && !closeAll && minNotional && notional && compareDecimalStrings(notional, minNotional) === -1) {
      setSubmitError(t("Order notional is below the market minimum."));
      return;
    }
    if (amountBased) {
      if (availableUsdt === null || !notional || !mobileReserveFactor) {
        setSubmitError(t("Your available balance could not be verified. No order was sent."));
        return;
      }
      const scaledBalance = multiplyDecimalStrings(availableUsdt, String(effectiveMobileLeverage));
      const scaledReserve = multiplyDecimalStrings(notional, mobileReserveFactor);
      const affordable = scaledReserve && scaledBalance ? compareDecimalStrings(scaledReserve, scaledBalance) : undefined;
      if (affordable !== 0 && affordable !== -1) {
        setSubmitError(t("Insufficient available USDT balance."));
        return;
      }
    }
    const intent: PerpOrderInput = {
      symbol: selectedMarket.symbol,
      type: orderType,
      side: requestedSide,
      price: orderType === "limit" ? price.trim() : undefined,
      quantity: orderQuantity,
      leverage: mobile ? effectiveMobileLeverage : effectiveLeverage,
      reduceOnly: reducing,
      closePosition: closeAll,
      clientOrderId: window.crypto.randomUUID(),
    };
    await sendPerpOrder(intent, orderStorageKey, false);
  }

  async function runPositionAction(action: { kind: "cancel"; orderId: string } | { kind: "close"; position: PerpPosition }) {
    if (status !== "authenticated" || !accountUid || orderLock.current || actionLock.current) return;
    actionLock.current = true;
    setActionBusy(true);
    setActionFeedback(null);
    const cancel = action.kind === "cancel";
    const target = cancel ? action.orderId : action.position.position_id;
    // A retry in this tab cannot turn into a new instruction, even after a
    // refresh. Close keys belong to a position ID, never to a symbol alone.
    const storageKey = `btcbox.perp.action.v1.${encodeURIComponent(accountUid)}.${action.kind}.${encodeURIComponent(target)}`;
    const pending = cancel
      ? "Perpetual cancel result is unconfirmed. Check open orders before retrying."
      : "Perpetual close-position result is unconfirmed. Check positions before retrying.";
    const rejected = cancel
      ? "Cancellation was rejected. Check the order status."
      : "Close request was rejected. Check your positions.";
    const feedback = (message: string, kind: "status" | "alert" = "alert") => setActionFeedback({ message, kind });
    const clear = () => { try { window.sessionStorage.removeItem(storageKey); } catch { /* retaining the key is safer than a new request */ } };
    let retry = false;
    let acknowledged = false;
    try {
      let requestId: string;
      try {
        const saved = window.sessionStorage.getItem(storageKey);
        retry = saved !== null;
        if (saved !== null && !/^[A-Za-z0-9_-]{16,100}$/.test(saved)) throw new Error("Invalid saved request");
        requestId = saved ?? window.crypto.randomUUID();
        if (!retry) window.sessionStorage.setItem(storageKey, requestId);
      } catch {
        feedback("This browser cannot safely save the request. Nothing was sent.");
        return;
      }
      const result = cancel
        ? await cancelPerpOrder({ orderId: action.orderId, clientCancelId: requestId })
        : await closePerpPosition({ symbol: action.position.symbol, clientOrderId: requestId });
      acknowledged = true;
      const history = await getPerpOrderHistory();
      const row = history.find((item) => item.order_id === (cancel ? action.orderId : result.order_id));
      const state = row?.status.toLowerCase();
      if (cancel && (state === "cancelled" || state === "canceled")) {
        setOpenOrders((orders) => orders.filter((item) => item.order_id !== action.orderId));
        clear();
        feedback("Order cancellation confirmed in order history.", "status");
      } else if (cancel && (state === "filled" || state === "rejected")) {
        clear();
        feedback("The order is closed, but cancellation was not confirmed. Check order history.");
      } else if (!cancel && state === "filled") {
        const latest = await getPerpPositions();
        setPositions(latest);
        const remains = latest.some((item) => item.symbol === action.position.symbol && item.side === action.position.side);
        clear();
        feedback(remains ? "Close order filled, but a position remains. Check Positions." : "Position closed.", "status");
      } else if (!cancel && (state === "cancelled" || state === "canceled" || state === "rejected")) {
        clear();
        feedback(rejected);
      } else {
        feedback(pending);
      }
    } catch (reason) {
      const definite = reason instanceof ApiError &&
        (reason.status === 400 || reason.status === 401 || reason.status === 403 ||
         reason.code === "PERPETUAL_ENGINE_UNAVAILABLE" || reason.code === "NO_POSITION");
      if (!acknowledged && !retry && definite) {
        clear();
        feedback(rejected);
      } else {
        // A rejection of a retry cannot prove the earlier request failed.
        feedback(pending);
      }
    } finally {
      setActionRefresh((value) => value + 1);
      actionLock.current = false;
      setActionBusy(false);
    }
  }

  const tabs: Array<[Tab, string]> = [
    ["positions", t("Positions")],
    ["open", t("Open orders")],
    ["history", t("Order history")],
    ["trades", t("Trade history")],
    ["funding", t("Funding history")],
  ];

  const signedOut = status !== "authenticated";
  const canSelectDepthPrice = !signedOut && !busy && !currentSavedOrder?.intent && !currentSavedOrder?.invalid;
  const guestOrderEntry = status === "loading" ? <TableSkeleton rows={2} /> : (
    <div className="py-2 xl:rounded-lg xl:border xl:border-brand-border xl:bg-brand-surface xl:p-4">
      <Button type="button" className="min-h-11 w-full whitespace-normal" onClick={(event) => {
        event.currentTarget.focus();
        openAuthDialog("login");
      }}>
        {t("Sign in to trade")}
      </Button>
    </div>
  );


  const pendingOrderEntry = currentSavedOrder?.invalid ? (
    <p role="alert" className="rounded-md border border-brand-danger/30 p-3 text-xs text-brand-danger">{t(INVALID_PERP_ORDER)}</p>
  ) : currentSavedOrder?.intent ? (
    <div className="space-y-2 rounded-lg border border-brand-border bg-brand-surface p-3" data-testid="perp-pending-order">
      <p role={busy ? "status" : "alert"} className="text-xs text-brand-text-secondary">{busy ? t("Submitting…") : t(PENDING_PERP_ORDER)}</p>
      <p className="break-words text-xs font-semibold text-brand-text">{currentSavedOrder.intent.symbol} · {currentSavedOrder.intent.side === "buy" ? t("Buy") : t("Sell")} · {currentSavedOrder.intent.quantity}{currentSavedOrder.intent.price ? " @ " + currentSavedOrder.intent.price : ""}</p>
      <p className="text-xs text-brand-text-secondary">{currentSavedOrder.intent.type === "limit" ? t("Limit") : t("Market")} · {currentSavedOrder.intent.leverage}×
        {currentSavedOrder.intent.closePosition ? " · " + t("Close position") : currentSavedOrder.intent.reduceOnly ? " · " + t("Reduce only") : ""}
      </p>
      <Button type="button" className="min-h-11 w-full whitespace-normal" disabled={busy || actionBusy || marketsFallback} onClick={() => {
        if (currentSavedOrder.intent) void sendPerpOrder(currentSavedOrder.intent, currentSavedOrder.key, true);
      }}>{t("Retry same order")}</Button>
      <details className="text-xs text-brand-text-muted">
        <summary className="cursor-pointer">{t("Technical details")}</summary>
        <p className="break-all">{t("Request reference")}: {currentSavedOrder.intent.clientOrderId}</p>
      </details>
    </div>
  ) : null;

  const actionFeedbackView = (actionBusy || actionFeedback) ? (
    <p role={actionFeedback?.kind ?? "status"} className={cn("my-2 rounded-md border border-brand-border px-3 py-2 text-xs", actionFeedback?.kind === "alert" ? "text-brand-danger" : "text-brand-text-secondary")}>
      {actionFeedback ? t(actionFeedback.message) : t("Submitting…")}
    </p>
  ) : null;

  const positionsBody = positionsLoading ? <TableSkeleton rows={2} /> : positionsError ? (
    <p className="p-4 text-sm text-brand-danger" role="alert">{positionsError}</p>
  ) : positions.length === 0 ? (
    <EmptyState icon={Inbox} title={t("No open positions.")} />
  ) : (
    <div className="space-y-0 xl:space-y-3">
      {positions.map((pos) => {
        const upnl = pnl(pos.unrealized_pnl, locale);
        const rpnl = pos.realized_pnl !== undefined ? pnl(pos.realized_pnl, locale) : null;
        const { distanceToLiquidationPct } = positionRiskMetrics(fromPerpPosition(pos));
        const liquidationEstimate = Number(pos.liquidation_price) > 0 ? `≈ ${money(pos.liquidation_price, locale)}` : EM_DASH;
        const riskPct = (value: number | null) => value === null ? EM_DASH : `${money(value, locale, 2)}%`;
        return (
          <div key={pos.position_id} className="space-y-3 border-b border-brand-border/60 px-4 py-3 text-xs last:border-b-0 xl:rounded-lg xl:border xl:bg-brand-surface-2/50 xl:p-4 xl:last:border-b">
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2 xl:gap-3">
                <span className="truncate text-sm font-bold text-brand-text">{pos.symbol}</span>
                {typeof pos.leverage === "number" && Number.isInteger(pos.leverage) && pos.leverage >= 1 ? (
                  <span data-testid="perp-position-leverage" className="rounded border border-brand-border bg-brand-surface px-1.5 py-0.5 font-mono text-[10px] text-brand-text-muted max-xl:rounded-sm max-xl:px-[3px] max-xl:py-px max-xl:leading-[12px]">{pos.leverage}×</span>
                ) : null}
              </div>
              {sideBadge(pos.side, t)}
            </div>
            <div data-testid="perp-position-fields" className="grid grid-cols-6 gap-x-3 gap-y-2.5 font-mono xl:grid-cols-5">
              <div className="col-span-2 max-xl:grid max-xl:min-w-0 max-xl:grid-rows-[1fr_auto] max-xl:gap-y-0.5 max-xl:[overflow-wrap:anywhere] xl:col-span-1"><span className="block text-[10px] text-brand-text-muted">{t("Size")}</span><span className="bf-tabular font-medium text-brand-text">{money(pos.quantity, locale, 6)}</span></div>
              <div className="col-span-2 max-xl:grid max-xl:min-w-0 max-xl:grid-rows-[1fr_auto] max-xl:gap-y-0.5 max-xl:[overflow-wrap:anywhere] xl:col-span-1"><span className="block text-[10px] text-brand-text-muted">{t("Entry price")}</span><span className="bf-tabular font-medium text-brand-text">{money(pos.entry_price, locale)}</span></div>
              <div className="col-span-2 max-xl:grid max-xl:min-w-0 max-xl:grid-rows-[1fr_auto] max-xl:gap-y-0.5 max-xl:[overflow-wrap:anywhere] xl:col-span-1"><span className="block text-[10px] text-brand-text-muted">{t("Mark price")}</span><span className="bf-tabular font-medium text-brand-text">{money(pos.mark_price, locale)}</span></div>
              <div className="col-span-3 max-xl:grid max-xl:min-w-0 max-xl:grid-rows-[1fr_auto] max-xl:gap-y-0.5 max-xl:[overflow-wrap:anywhere] xl:col-span-1"><span className="block text-[10px] text-brand-text-muted">{t("Isolated margin")}</span><span className="bf-tabular font-medium text-brand-text">{money(pos.isolated_margin, locale)} USDT</span></div>
              <div className="col-span-3 max-xl:grid max-xl:min-w-0 max-xl:grid-rows-[1fr_auto] max-xl:gap-y-0.5 max-xl:[overflow-wrap:anywhere] xl:col-span-1"><span className="block text-[10px] text-brand-text-muted">{t("Unrealized PnL")}</span><span className={cn("bf-tabular font-bold", upnl.className)}>{upnl.text} USDT</span></div>
            </div>
            <div data-testid="perp-position-risk" role="group" aria-label={t("Position risk")} className="grid grid-cols-2 gap-x-3 border-t border-brand-border/50 pt-2.5 font-mono xl:gap-x-2">
              <div className="max-xl:grid max-xl:min-w-0 max-xl:grid-rows-[1fr_auto] max-xl:gap-y-0.5 max-xl:[overflow-wrap:anywhere]"><span className="block text-[10px] text-brand-text-muted">{t("Liquidation price")}</span><span className="bf-tabular font-medium text-brand-danger">{liquidationEstimate}</span></div>
              <div className="max-xl:grid max-xl:min-w-0 max-xl:grid-rows-[1fr_auto] max-xl:gap-y-0.5 max-xl:[overflow-wrap:anywhere]"><span className="block text-[10px] text-brand-text-muted">{t("To liquidation")}</span><span className={cn("bf-tabular font-medium", distanceToLiquidationPct === 0 ? "text-brand-danger" : "text-brand-text")}>{riskPct(distanceToLiquidationPct)}</span></div>
            </div>
            {rpnl ? (
              <div className="flex items-center justify-between border-t border-brand-border/40 pt-2 font-mono">
                <span className="text-[10px] text-brand-text-muted">{t("Realized PnL")}</span>
                <span className={cn("bf-tabular font-bold", rpnl.className)}>{rpnl.text} USDT</span>
              </div>
            ) : null}
            <Button data-testid="perp-position-close" size="sm" variant="outline" className="h-10 w-full border-brand-danger/40 text-xs font-semibold text-brand-danger hover:bg-brand-danger/10" disabled={actionBusy || busy || !accountUid || positionsLoading} onClick={() => void runPositionAction({ kind: "close", position: pos })}>
              {t("Close position")}
            </Button>
          </div>
        );
      })}
    </div>
  );

  const openOrdersBody = positionsLoading ? <TableSkeleton rows={2} /> : ordersError ? (
    <p className="p-4 text-sm text-brand-danger" role="alert">{ordersError}</p>
  ) : openOrders.length === 0 ? (
    <EmptyState icon={Inbox} title={t("No open orders")} />
  ) : (
    <div className="overflow-x-auto">
      <table className="w-full text-left text-xs font-mono">
        <thead>
          <tr className="border-b border-brand-border/40 text-brand-text-muted">
            <th className="px-2 py-2 font-medium">{t("Symbol")}</th>
            <th className="px-2 py-2 font-medium">{t("Type")}</th>
            <th className="px-2 py-2 font-medium">{t("Side")}</th>
            <th className="px-2 py-2 text-right font-medium">{t("Price")}</th>
            <th className="px-2 py-2 text-right font-medium">{t("Quantity")}</th>
            <th className="px-2 py-2 text-right font-medium">{t("Action")}</th>
          </tr>
        </thead>
        <tbody>
          {openOrders.map((o) => (
            <tr key={o.order_id} className="border-b border-brand-border/20 hover:bg-brand-surface-2/40">
              <td className="px-2 py-3 font-bold text-brand-text">{o.symbol}</td>
              <td className="px-2 py-3 uppercase text-brand-text-muted">{o.type}</td>
              <td className="px-2 py-3">{sideBadge(o.side, t)}</td>
              <td className="bf-tabular px-2 py-3 text-right font-medium">{money(o.price, locale)}</td>
              <td className="bf-tabular px-2 py-3 text-right font-medium">{money(o.quantity, locale, 6)}</td>
              <td className="px-2 py-3 text-right">
                <Button size="sm" variant="outline" className="h-8 border-brand-danger/30 px-2 text-[11px] text-brand-danger hover:bg-brand-danger/10" disabled={actionBusy || busy || !accountUid || positionsLoading} onClick={() => void runPositionAction({ kind: "cancel", orderId: o.order_id })}>
                  {t("Cancel")}
                </Button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );

  const mobileHistoryBody = historyError ? (
    <p className="p-4 text-sm text-brand-danger" role="alert">{historyError}</p>
  ) : orderHistory.length === 0 ? (
    <EmptyState icon={Inbox} title={t("No order history")} />
  ) : (
    <div className="space-y-2 px-4">
      {orderHistory.map((o) => (
        <div key={o.order_id} className="rounded-lg bg-brand-surface-hover px-3 py-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[12px] font-bold text-brand-text">{o.symbol}</span>
            {sideBadge(o.side, t)}
          </div>
          <div className="mt-1.5 grid grid-cols-2 gap-x-3 gap-y-1 font-mono text-[11px]">
            <div className="flex justify-between"><span className="text-[10px] text-brand-text-muted">{t("Type")}</span><span className="uppercase text-brand-text-secondary">{o.type}</span></div>
            <div className="flex justify-between"><span className="text-[10px] text-brand-text-muted">{t("Price")}</span><span className="text-brand-text">{money(o.price, locale)}</span></div>
            <div className="flex justify-between"><span className="text-[10px] text-brand-text-muted">{t("Quantity")}</span><span className="text-brand-text">{money(o.quantity, locale, 6)}</span></div>
            <div className="flex justify-between"><span className="text-[10px] text-brand-text-muted">{t("Status")}</span><span className="text-brand-text-secondary">{o.status}</span></div>
          </div>
        </div>
      ))}
    </div>
  );

  const mobileSegLabels: Array<["positions" | "open" | "history", string, number]> = [
    ["positions", t("Positions"), positions.length],
    ["open", t("Open orders"), openOrders.length],
    ["history", t("History"), orderHistory.length],
  ];

  const mobilePositionsAndOrders = (
    <BottomOrderPanel
      ariaLabel={t("Orders and history")}
      className="flex-1 border-t border-brand-border/60"
      tabs={mobileSegLabels.map(([key, label, count]) => ({ key, label: `${label} (${count})` }))}
      active={mobileSegTab}
      onActiveChange={(key) => { setMobileSegTab(key as "positions" | "open" | "history"); setMobileTabsExpanded(true); }}
      expanded={mobileTabsExpanded}
      onToggle={() => setMobileTabsExpanded((value) => !value)}
    >
      {mobileSegTab === "positions"
        ? (positions.length === 0 && !positionsLoading && !positionsError ? <BottomPanelEmpty>{t("No positions")}</BottomPanelEmpty> : positionsBody)
        : mobileSegTab === "open"
          ? (ordersError ? openOrdersBody : openOrders.length === 0 && !positionsLoading ? <BottomPanelEmpty>{t("No orders")}</BottomPanelEmpty> : openOrdersBody)
          : (historyError ? mobileHistoryBody : orderHistory.length === 0 ? <BottomPanelEmpty>{t("No history")}</BottomPanelEmpty> : mobileHistoryBody)}
    </BottomOrderPanel>
  );


  const priceTick = Number(selectedMarket?.price_tick) > 0 ? Number(selectedMarket?.price_tick) : 0.01;
  // Tick precision is not always a power of ten (for example 0.25 or 0.005).
  // Derive decimal places from the source tick string instead of log10 rounding.
  const marketPriceDecimals = decimalsFromTick(selectedMarket?.price_tick);
  const priceDecimals = marketPriceDecimals >= 0 ? marketPriceDecimals : 2;
  const stepPrice = (delta: number) => {
    const current = Number(price);
    const base = Number.isFinite(current) && current > 0 ? current : 0;
    // Move to the adjacent valid tick. This also corrects an off-tick typed
    // value in the direction requested, without introducing float residue.
    const scaled = base / priceTick;
    const tickIndex = delta > 0
      ? Math.floor(scaled + 1e-10) + 1
      : Math.ceil(scaled - 1e-10) - 1;
    const next = Math.max(priceTick, roundTo(tickIndex * priceTick, priceDecimals));
    setPrice(next.toFixed(priceDecimals));
  };

  const leverageOptions = useMemo(() => {
    const base = ([10, 20, 50, 100] as const).filter((n) => n <= maxLeverage);
    if (maxLeverage > 0 && !base.includes(maxLeverage as (typeof base)[number])) {
      return [...base, maxLeverage];
    }
    return base;
  }, [maxLeverage]);

  const orderEntryCard = (
    <Card className="border-0 bg-transparent shadow-none">
      <CardHeader className="border-b border-brand-border/60 px-3 pb-2 pt-3">
        <CardTitle className="text-xs font-bold">{t("Place order")}</CardTitle>
      </CardHeader>
      <CardContent className="px-3 pb-3 pt-2.5">
        <form onSubmit={(e) => void submitOrder(e)} className="space-y-2">
          <div className="grid grid-cols-2 gap-1 rounded-md bg-brand-surface-2/70 p-1" role="group" aria-label={t("Order type")}>
            {(["limit", "market"] as const).map((kind) => (
              <button
                key={kind}
                type="button"
                aria-pressed={orderType === kind}
                onClick={() => setOrderType(kind)}
                className={cn(
                  "min-h-7 rounded text-[11px] font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-accent/50",
                  orderType === kind ? "bg-brand-surface text-brand-text shadow-sm" : "text-brand-text-muted hover:text-brand-text",
                )}
              >
                {kind === "limit" ? t("Limit") : t("Market")}
              </button>
            ))}
          </div>

          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              aria-pressed={side === "buy"}
              onClick={() => setSide("buy")}
              className={cn(
                "inline-flex min-h-9 items-center justify-center gap-1.5 rounded-md text-[11px] font-bold transition-colors",
                side === "buy" ? "bg-brand-accent text-[#05201A]" : "border border-brand-border bg-brand-surface-2 text-brand-text-secondary hover:border-brand-border-strong",
              )}
            >
              {t("Long")}
            </button>
            <button
              type="button"
              aria-pressed={side === "sell"}
              onClick={() => setSide("sell")}
              className={cn(
                "inline-flex min-h-9 items-center justify-center gap-1.5 rounded-md text-[11px] font-bold transition-colors",
                side === "sell" ? "bg-brand-danger text-white" : "border border-brand-border bg-brand-surface-2 text-brand-text-secondary hover:border-brand-border-strong",
              )}
            >
              {t("Short")}
            </button>
          </div>

          <div className="rounded-md border border-brand-border/60 bg-brand-surface-2/30 px-2.5 py-2">
            <div className="mb-1.5 flex items-center justify-end">
              <span className="rounded bg-brand-surface px-1.5 py-0.5 text-[10px] font-medium text-brand-text-muted">{t("Cross")}</span>
            </div>
            <div className="grid gap-1" role="group" aria-label={t("Leverage")} data-testid="perp-desktop-leverage-pills"
              style={{ gridTemplateColumns: `repeat(${leverageOptions.length}, minmax(0, 1fr))` }}>
              {leverageOptions.map((n) => (
                <button key={n} type="button" aria-pressed={effectiveLeverage === n} onClick={() => setLeveragePills(n)}
                  className={cn("min-h-6 rounded text-[10px] font-semibold tabular-nums transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-accent/50",
                    effectiveLeverage === n ? "bg-brand-accent/15 text-brand-accent" : "text-brand-text-muted hover:bg-brand-surface-2 hover:text-brand-text")}>{n}×</button>
              ))}
            </div>
          </div>

          {orderType === "limit" ? (
            <div>
              <label className="mb-1 block text-[10px] font-medium uppercase tracking-wide text-brand-text-muted">{t("Price")} <span>(USDT)</span></label>
              <div className="flex items-center gap-1">
                <button type="button" aria-label={t("Decrease price")} onClick={() => stepPrice(-1)} className="flex h-9 w-9 shrink-0 items-center justify-center rounded border border-brand-border bg-brand-surface-2 text-brand-text-muted hover:border-brand-accent hover:text-brand-text"><Minus className="h-3.5 w-3.5" /></button>
                <input
                  inputMode="decimal"
                  value={price}
                  onChange={(e) => setPrice(sanitizeDecimal(e.target.value, priceDecimals))}
                  placeholder={markPrice === null ? "0.00" : money(markPrice, "en-US", 2)}
                  aria-label={t("Price")}
                  className="bf-tabular h-9 min-w-0 flex-1 rounded border border-brand-border bg-brand-surface-2 px-2 font-mono text-sm text-brand-text outline-none transition-colors focus:border-brand-accent"
                />
                <button type="button" aria-label={t("Increase price")} onClick={() => stepPrice(1)} className="flex h-9 w-9 shrink-0 items-center justify-center rounded border border-brand-border bg-brand-surface-2 text-brand-text-muted hover:border-brand-accent hover:text-brand-text"><Plus className="h-3.5 w-3.5" /></button>
              </div>
            </div>
          ) : null}

          <div>
            <label className="mb-1 block text-[10px] font-medium uppercase tracking-wide text-brand-text-muted">
              {t("Quantity")} <span>({selectedMarket?.base_asset ?? "BTC"})</span>
            </label>
            <input
              inputMode="decimal"
              value={quantity}
              onChange={(e) => setQuantity(sanitizeDecimal(e.target.value, quantityDecimals))}
              placeholder={selectedMarket ? String(selectedMinQuantity ?? "0.0000") : "0.0000"}
              aria-label={t("Quantity")}
              className="bf-tabular h-9 w-full rounded border border-brand-border bg-brand-surface-2 px-2 font-mono text-sm text-brand-text outline-none transition-colors focus:border-brand-accent"
            />
          </div>

          {orderType === "limit" ? (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 py-0.5 text-[10px]">
              <label className="flex cursor-pointer items-center gap-1.5 text-brand-text-secondary"><input type="checkbox" checked={reduceOnly} onChange={(e) => setReduceOnly(e.target.checked)} className="h-3.5 w-3.5 rounded border-brand-border accent-brand-accent" />{t("Reduce only")}</label>
              <label className="flex cursor-pointer items-center gap-1.5 text-brand-text-secondary"><input type="checkbox" checked={closePosition} onChange={(e) => setClosePosition(e.target.checked)} className="h-3.5 w-3.5 rounded border-brand-border accent-brand-accent" />{t("Close position")}</label>
            </div>
          ) : null}

          <div className="flex items-center justify-between border-t border-brand-border/60 pt-2 text-xs">
            <span className="text-brand-text-muted">{t("Estimated margin")}</span>
            <span className="bf-tabular font-mono font-semibold text-brand-text">{estimatedMargin === null ? EM_DASH : `${money(estimatedMargin, locale, 2)} USDT`}</span>
          </div>

          {submitError ? <div role="alert" className="flex items-start gap-2 rounded-md border border-brand-danger/30 bg-brand-danger/10 p-2 text-[11px] leading-relaxed text-brand-danger"><AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" /><div className="min-w-0 space-y-1"><p>{submitError}</p>{submitFailure ? <details className="text-[11px] leading-5 text-brand-text-muted"><summary className="cursor-pointer select-none font-semibold text-brand-text-secondary">{t("Technical details")}</summary><p className="mt-1 break-all font-mono">{t("Request reference")}: {submitFailure.reference}</p></details> : null}</div></div> : null}
          {submitOk ? <p role="status" className="flex items-start gap-2 rounded-md border border-brand-success/30 bg-brand-success/10 p-2 text-[11px] text-brand-success"><CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" />{submitOk}</p> : null}

          <Button
            type="submit"
            disabled={busy || actionBusy || !currentSavedOrder || marketsFallback || !selectedMarket || (orderType === "limit" && !price) || !quantity}
            loading={busy}
            className={cn("min-h-9 w-full text-[11px] font-bold", side === "buy" ? "bg-brand-accent text-[#05201A] hover:bg-brand-accent/90" : "bg-brand-danger text-white hover:bg-brand-danger/90")}
          >
            {side === "buy" ? t("Long") : t("Short")}
          </Button>
        </form>
      </CardContent>
    </Card>
  );

  // Do not call the position size "available to close": other orders could reduce it before execution.
  const mobileHoldingQuantity = (side: "long" | "short"): number | string | null => {
    if (!selectedMarket || !accountUid || positionsOwner !== accountUid || positionsLoading || positionsError) return null;
    const holding = positions.find((position) => position.symbol === selectedMarket.symbol && position.side === side);
    if (!holding) return 0;
    return Number.isFinite(Number(holding.quantity)) && Number(holding.quantity) > 0 ? holding.quantity : null;
  };
  const canCloseMobile = (direction: "buy" | "sell", qty: string): boolean => {
    const holding = nonNegativeDecimal(mobileHoldingQuantity(direction === "buy" ? "short" : "long"));
    const amount = qty.replace(/^\./, "0.").replace(/\.$/, "");
    const relative = holding === null ? undefined : compareDecimalStrings(amount, holding);
    return compareDecimalStrings(amount, "0") === 1 && (relative === -1 || relative === 0);
  };
  const mobileOrderEntry = (
    <form onSubmit={(e) => void submitOrder(e, true)} className="compact-trade-form flex h-full flex-col gap-1 text-brand-text">
      <div className="grid grid-cols-2 rounded-md border border-brand-border/60" role="group" aria-label={t("Position intent")}>
        {(["open", "close"] as const).map((kind) => (
          <button key={kind} type="button" aria-pressed={mobileSideTab === kind}
            onClick={() => { if (kind !== mobileSideTab) { setMobileSideTab(kind); setMobileQuantity(""); setSubmitError(""); setSubmitOk(""); } }}
            className={cn("flex h-10 min-w-0 items-center justify-center rounded-[5px] px-1 text-center text-[13px] leading-tight font-semibold transition-colors focus-visible:z-10 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-brand-accent",
              mobileSideTab === kind ? "bg-brand-surface-hover text-brand-text" : "text-brand-text-muted hover:text-brand-text")}>
            {kind === "open" ? t("Open position") : t("Close position")}
          </button>
        ))}
      </div>

      {mobileSideTab === "open" ? (
        <div data-testid="perp-mobile-margin-row" className="grid grid-cols-2 gap-1.5">
          <span className="flex h-10 min-w-0 items-center justify-center rounded-md bg-brand-surface-2 px-1 text-center text-xs leading-tight text-brand-text-muted">{t("Isolated")}</span>
          <MobileLeveragePicker key={selectedMarket?.symbol} value={effectiveMobileLeverage}
            max={mobileMaxLeverage} disabled={busy || actionBusy || marketsFallback || !selectedMarket}
            onChange={(next) => { setMobileLeverage(next); setSubmitError(""); setSubmitOk(""); }} />
        </div>
      ) : null}

      <div className="relative">
        <label className="sr-only" htmlFor="mobile-order-type">{t("Order type")}</label>
        <Select
          id="mobile-order-type"
          value={orderType}
          onChange={(event) => {
            setOrderType(event.target.value as "limit" | "market");
            setSubmitError("");
            setSubmitOk("");
          }}
          className="h-10 w-full rounded-lg bg-brand-surface-2 pl-3 text-[13px] font-medium text-brand-text"
        >
          <option value="market">{t("Market order")}</option>
          <option value="limit">{t("Limit order")}</option>
        </Select>
      </div>

      {orderType === "limit" ? <div className="flex h-9 items-center justify-between rounded-lg bg-brand-surface-2 px-3">
          <input type="text" inputMode="decimal" value={price}
            onChange={(e) => setPrice(sanitizeDecimal(e.target.value, priceDecimals))}
            placeholder={markPrice === null ? t("Price") : money(markPrice, "en-US", 2)}
            aria-label={t("Price")}
            className="w-full bg-transparent font-mono text-[13px] font-medium tabular-nums outline-none placeholder:text-brand-text-muted" />
        <span className="ml-2 shrink-0 text-[11px] font-medium text-brand-text-muted">USDT</span>
      </div> : null}

      {/* 市价模式：初始保证金 (USDT) 输入（币安风格） */}
      {mobileMarketOpen ? (
        <div className="flex h-9 items-center justify-between rounded-lg bg-brand-surface-2 px-3">
          <input type="text" inputMode="decimal" value={marginInput}
            onChange={(e) => { setMarginInput(sanitizeDecimal(e.target.value, 2)); setSubmitError(""); setSubmitOk(""); }}
            onKeyDown={(e) => { if (e.key === "Enter") e.preventDefault(); }}
            maxLength={24}
            placeholder={t("Initial margin")} aria-label={t("Initial margin")}
            className="w-full bg-transparent font-mono text-[13px] font-medium tabular-nums outline-none placeholder:text-brand-text-muted" />
          <span className="ml-2 shrink-0 text-[11px] font-medium text-brand-text-muted">USDT</span>
        </div>
      ) : null}

      {!mobileMarketOpen ? <div className="flex h-9 items-center justify-between rounded-lg bg-brand-surface-2 px-3">
        <input type="text" inputMode="decimal" value={mobileQuantity}
          onChange={(e) => setMobileQuantity(sanitizeDecimal(e.target.value, decimalsFromTick(mobileLotStep)))}
          placeholder={mobileSideTab === "close" ? t("Quantity") : selectedMarket?.min_quantity ?? "0.0000"}
          aria-label={t("Quantity")}
          className="w-full bg-transparent font-mono text-[13px] font-medium tabular-nums outline-none placeholder:text-brand-text-muted" />
        <span className="ml-2 shrink-0 text-[11px] font-medium text-brand-text-muted">{selectedMarket?.base_asset ?? "BTC"}</span>
      </div> : null}

      {mobileMarketOpen ? (
        <div className="relative flex h-8 items-center">
          <div className="pointer-events-none absolute inset-x-1 flex items-center justify-between" aria-hidden="true">
            <div className="absolute inset-x-0 h-0.5 bg-brand-border">
              <div className="h-full bg-brand-accent" style={{ width: `${mobileAllocation}%` }} />
            </div>
            {[0, 25, 50, 75, 100].map((stop) => (
              <span key={stop} className={cn("relative size-1.5 rounded-full", stop <= mobileAllocation ? "bg-brand-accent" : "bg-brand-border")} />
            ))}
          </div>
          <input type="range" min="0" max="100" step="1" value={mobileAllocation}
            aria-label={t("Margin allocation")} aria-valuetext={`${mobileAllocation}%`}
            disabled={!availableUsdt || Number(availableUsdt) <= 0 || !mobileQuoteReady}
            onChange={(e) => applyMarketAllocation(Number(e.target.value))}
            className="perp-margin-range relative m-0 h-full w-full min-w-0 cursor-pointer bg-transparent disabled:cursor-not-allowed disabled:opacity-50" />
        </div>
      ) : null}

      {/* 百分比快速下单（币安风格：菱形手柄 + 小圆点轨道） */}
      {mobileSideTab === "open" && !mobileMarketOpen ? <div className="relative flex w-full items-center justify-between" style={{ height: 20 }}>
        {/* 底层细轨道 */}
        <div className="absolute inset-x-0 bg-brand-surface-2" style={{ height: 2 }} />
        {/* 已选进度（绿色，纯水平细线） */}
        <div className="absolute left-0 bg-brand-accent" style={{ height: 2, width: `${mobilePercent}%` }} />
        {/* 5 个刻度点 0/25/50/75/100（点击填入对应比例） */}
        {[0, 25, 50, 75, 100].map((step) => (
          <button key={step} type="button" onClick={() => applyMarginPercent(step)} aria-label={`${step}%`}
            className="relative z-10 flex items-center justify-center"
            style={{
              width: 20,
              height: 20,
              padding: 0,
              border: "none",
              background: "transparent",
              appearance: "none",
              flexShrink: 0,
            }}>
            {/* 当前选中位置显示菱形手柄，其余为小圆点 */}
            {mobilePercent === step ? (
              <span style={{
                width: 10,
                height: 10,
                transform: "rotate(45deg)",
                backgroundColor: "#eaecef",
                display: "block",
              }} />
            ) : (
              <span style={{
                width: 6,
                height: 6,
                borderRadius: "50%",
                backgroundColor: mobilePercent >= step ? "#0ecb81" : "#1e2329",
                border: mobilePercent >= step ? "none" : "1.5px solid #4a5158",
                display: "block",
              }} />
            )}
          </button>
        ))}
      </div> : null}

      {mobileMarketOpen ? <div className="space-y-0.5 px-0.5 text-[11px] tabular-nums">
        <div className="flex items-baseline justify-between gap-2">
          <span className="text-brand-text-muted">{t("Available")}</span>
          <span className="min-w-0 break-all text-right">{availableUsdt === null ? EM_DASH : `${money(availableUsdt, locale, 2)} USDT`}</span>
        </div>
        <div className="flex items-baseline justify-between gap-2">
          <span className="text-brand-text-muted">{t("Quantity")}</span>
          <span className="min-w-0 break-all text-right" data-testid="perp-market-quantity">
            {compareDecimalStrings(mobileMarketQuantity, "0") !== 1 ? EM_DASH : `${formatDecimalAmount(mobileMarketQuantity, locale, 18)} ${baseAsset}`}
          </span>
        </div>
      </div> : null}

      {mobileSideTab === "open" && !mobileMarketOpen ? <div className="grid grid-cols-2 gap-2 text-[11px] tabular-nums">
        <div className="min-w-0">
          <span className="block break-words text-[10px] leading-4 text-brand-text-muted">{t("Available")}</span>
          <span className="block break-all font-medium leading-4 text-brand-text">{availableUsdt === null ? EM_DASH : `${money(availableUsdt, locale, 2)} USDT`}</span>
        </div>
        <div className="min-w-0 text-right">
          <span className="block break-words text-[10px] leading-4 text-brand-text-muted">{t("Openable")}</span>
          <span className="block break-all font-medium leading-4 text-brand-text">{openableQty === null ? EM_DASH : `${money(openableQty, locale, 4)} ${baseAsset}`}</span>
        </div>
      </div> : null}

      {mobileSideTab === "open" && !mobileMarketOpen ? <div className="flex justify-between text-[12px] tabular-nums"><span className="text-brand-text-muted">{t("Open margin")}</span><span className="text-brand-text">{mobileLimitMargin === null ? EM_DASH : `${money(mobileLimitMargin, locale, 2)} USDT`}</span></div> : null}

      <div className={cn("grid", mobileSideTab === "close" || mobileMarketOpen ? "grid-cols-1 gap-2 pt-1" : "grid-cols-2 gap-1")}>
        {(mobileSideTab === "close" ? ["sell", "buy"] as const : ["buy", "sell"] as const).map((direction) => {
          const closing = mobileSideTab === "close";
          const holding = closing ? mobileHoldingQuantity(direction === "buy" ? "short" : "long") : null;
          return (
            <div key={direction} className="min-w-0 space-y-0.5">
              {closing ? <div className="flex items-start justify-between gap-1 text-[10px] text-brand-text-muted">
                <span className="shrink-0">{t("Position")}</span>
                <span className="min-w-0 break-all text-right font-mono text-brand-text-secondary" data-testid={`perp-held-${direction === "buy" ? "short" : "long"}`}>
                  {holding === null ? EM_DASH : `${formatDecimalAmount(holding, locale, 18)} ${baseAsset}`}
                </span>
              </div> : null}
              <button type="submit" name="side" value={direction}
                disabled={busy || actionBusy || !currentSavedOrder || marketsFallback || closing && !canCloseMobile(direction, mobileQuantity)}
                className={cn("flex h-10 w-full items-center justify-center gap-1 rounded-md text-[13px] font-bold text-white transition hover:opacity-90 active:scale-[0.99] disabled:opacity-40", direction === "buy" ? "bg-brand-success" : "bg-brand-danger")}>
                <span>{closing ? t(direction === "buy" ? "Close short" : "Close long") : mobileMarketOpen ? t(direction === "buy" ? "Open long" : "Open short") : t(direction === "buy" ? "Buy" : "Sell")}</span>
                {!closing && !mobileMarketOpen && (direction === "buy" ? <TrendingUp className="h-3.5 w-3.5 shrink-0" aria-hidden="true" /> : <TrendingDown className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />)}
              </button>
            </div>
          );
        })}
      </div>

      {submitError ? <div role="alert" className="flex items-start gap-1.5 rounded-md border border-brand-danger/30 bg-brand-danger/10 p-2 text-[11px] text-brand-danger"><AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" /><div className="min-w-0 space-y-0.5"><p>{submitError}</p>{submitFailure ? <details className="text-[10px] leading-4 text-brand-text-muted"><summary className="cursor-pointer select-none font-semibold text-brand-text-secondary">{t("Technical details")}</summary><p className="mt-0.5 break-all font-mono">{t("Request reference")}: {submitFailure.reference}</p></details> : null}</div></div> : null}
      {submitOk ? <p role="status" className="flex items-start gap-1.5 rounded-md border border-brand-success/30 bg-brand-success/10 p-2 text-[11px] text-brand-success"><CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" />{submitOk}</p> : null}
    </form>
  );



  const historyBody = () => {
    if (tab === "positions") return positionsBody;
    if (tab === "open") return openOrdersBody;
    if (tab === "history") {
      return positionsLoading ? <TableSkeleton rows={2} /> : historyError ? (
        <p className="p-4 text-sm text-brand-danger" role="alert">{historyError}</p>
      ) : orderHistory.length === 0 ? (
        <EmptyState icon={Inbox} title={t("No order history")} />
      ) : (
        <div className="overflow-x-auto"><table className="w-full text-left text-xs font-mono">
          <thead><tr className="border-b border-brand-border/40 text-brand-text-muted"><th className="px-2 py-2 font-medium">{t("Symbol")}</th><th className="px-2 py-2 font-medium">{t("Type")}</th><th className="px-2 py-2 font-medium">{t("Side")}</th><th className="px-2 py-2 text-right font-medium">{t("Price")}</th><th className="px-2 py-2 text-right font-medium">{t("Quantity")}</th><th className="px-2 py-2 font-medium">{t("Status")}</th></tr></thead>
          <tbody>{orderHistory.map((o) => (
            <tr key={o.order_id} className="border-b border-brand-border/20">
              <td className="px-2 py-3 font-bold text-brand-text">{o.symbol}</td>
              <td className="px-2 py-3 uppercase text-brand-text-muted">{o.type}</td>
              <td className="px-2 py-3">{sideBadge(o.side, t)}</td>
              <td className="bf-tabular px-2 py-3 text-right font-medium">{money(o.price, locale)}</td>
              <td className="bf-tabular px-2 py-3 text-right font-medium">{money(o.quantity, locale, 6)}</td>
              <td className="px-2 py-3 text-brand-text-muted">{o.status}</td>
            </tr>
          ))}</tbody>
        </table></div>
      );
    }
    if (tab === "trades") {
      return tabLoading ? <TableSkeleton rows={2} /> : tabError ? (
        <p className="p-4 text-sm text-brand-danger" role="alert">{tabError}</p>
      ) : trades.length === 0 ? (
        <EmptyState icon={Inbox} title={t("No trades yet")} />
      ) : (
        <div className="overflow-x-auto"><table className="w-full text-left text-xs font-mono">
          <thead><tr className="border-b border-brand-border/40 text-brand-text-muted"><th className="px-2 py-2 font-medium">{t("Side")}</th><th className="px-2 py-2 text-right font-medium">{t("Price")}</th><th className="px-2 py-2 text-right font-medium">{t("Quantity")}</th><th className="px-2 py-2 font-medium">{t("Time")}</th></tr></thead>
          <tbody>{trades.map((tr) => (
            <tr key={tr.trade_id} className="border-b border-brand-border/20">
              <td className="px-2 py-3">{sideBadge(tr.side, t)}</td>
              <td className="bf-tabular px-2 py-3 text-right font-medium">{money(tr.price, locale)}</td>
              <td className="bf-tabular px-2 py-3 text-right font-medium">{money(tr.quantity, locale, 6)}</td>
              <td className="px-2 py-3 text-brand-text-muted">{tr.created_at ?? EM_DASH}</td>
            </tr>
          ))}</tbody>
        </table></div>
      );
    }
    return tabLoading ? <TableSkeleton rows={2} /> : tabError ? (
      <p className="p-4 text-sm text-brand-danger" role="alert">{tabError}</p>
    ) : funding.length === 0 ? (
      <EmptyState icon={Inbox} title={t("No funding payments yet")} />
    ) : (
      <div className="overflow-x-auto"><table className="w-full text-left text-xs font-mono">
        <thead><tr className="border-b border-brand-border/40 text-brand-text-muted"><th className="px-2 py-2 font-medium">{t("Time")}</th><th className="px-2 py-2 text-right font-medium">{t("Funding rate")}</th><th className="px-2 py-2 text-right font-medium">{t("Mark price")}</th><th className="px-2 py-2 text-right font-medium">{t("Funding payment")}</th></tr></thead>
        <tbody>{funding.map((f, i) => {
          const pay = pnl(f.payment, locale, 6);
          return (
            <tr key={`${f.funding_at}-${i}`} className="border-b border-brand-border/20">
              <td className="px-2 py-3 text-brand-text-muted">{f.funding_at}</td>
              <td className="bf-tabular px-2 py-3 text-right font-medium">{money(f.funding_rate, locale, 6)}</td>
              <td className="bf-tabular px-2 py-3 text-right font-medium">{money(f.mark_price, locale)}</td>
              <td className={cn("bf-tabular px-2 py-3 text-right font-bold", pay.className)}>{pay.text}</td>
            </tr>
          );
        })}</tbody>
      </table></div>
    );
  };

  const historyCard = (
    <Card className="border-brand-border bg-brand-surface">
      <CardHeader className="border-b border-brand-border/60 pb-0">
        <div className="flex flex-wrap gap-3" role="tablist" aria-label={t("Orders and history")}>
          {tabs.map(([key, label]) => (
            <button key={key} type="button" role="tab" aria-selected={tab === key} onClick={() => setTab(key)}
              className={cn("relative pb-3 text-[11px] font-bold transition-colors", tab === key ? "text-brand-text" : "text-brand-text-muted hover:text-brand-text-secondary")}>
              {label}
              {tab === key ? <span className="absolute inset-x-0 bottom-0 h-0.5 rounded-full bg-brand-accent" /> : null}
            </button>
          ))}
        </div>
      </CardHeader>
      <CardContent className="pt-4">{historyBody()}</CardContent>
    </Card>
  );


  return (
    <>
      <h1 className="sr-only">{t("Perpetual")}</h1>
      {/* 移动端产品切换入口（现货 / 永续 / 秒合约 / 理财）：桌面端由全局顶栏承担，
          移动端顶栏收敛后这里补一个与现货页一致的产品导航。 */}
      <div className="xl:hidden">
        <TradeProductNav compact />
      </div>
      <div className="mx-auto flex w-full min-w-0 max-w-[430px] flex-col bg-brand-bg px-0 pb-3 text-brand-text md:pb-6 xl:min-h-dvh min-[600px]:max-w-none min-[600px]:px-4 xl:gap-4 xl:px-4 xl:pb-6 xl:pt-3">
        <header className="flex min-w-0 flex-col justify-center gap-2 px-4 pt-1.5 pb-0.5 xl:h-auto xl:border-b xl:border-brand-border/70 xl:bg-brand-bg xl:px-1 xl:pb-3 xl:pt-1">
          {/* 行 1：合约名（市场选择）+ 永续标签 + 图表入口 */}
          <div className="flex min-w-0 items-center gap-2">
            <div className="relative min-w-0">
                <button
                type="button"
                onClick={() => setSymbolPickerOpen(true)}
                disabled={busy || markets.length === 0}
                aria-haspopup="dialog"
                aria-expanded={symbolPickerOpen}
                className="flex min-w-0 items-center gap-1 rounded text-base font-semibold leading-none text-brand-text transition-colors hover:text-brand-text-secondary xl:text-lg"
              >
                <span className="truncate">{selectedMarket ? `${selectedMarket.base_asset ?? selectedMarket.symbol.replace(/USDT$/i, "")}/USDT` : "—"}</span>
                <ChevronDown className="h-4 w-4 shrink-0 text-brand-text-muted" aria-hidden="true" />
              </button>
            </div>
            <Badge variant="outline" className={cn("shrink-0 border-brand-violet/30 bg-brand-violet/10 px-1.5 py-0.5 text-[10px] leading-none text-brand-violet", COMPACT_MOBILE_BADGE)}>{t("Perpetual")}</Badge>
            <div className="ml-auto flex shrink-0 items-center gap-1">
              <Button type="button" variant="ghost" size="icon" aria-label={t("Chart")} className="h-8 w-8 text-brand-text-muted" onClick={() => setDialogOpen(true)}>
                <BarChart3 className="h-4 w-4" aria-hidden="true" />
              </Button>
            </div>
          </div>
          {/* 币安式：涨跌幅紧跟交易对名下方（红绿醒目） */}
          <div className="hidden min-w-0 items-baseline gap-2 md:flex">
            <span className="shrink-0 text-[10px] text-brand-text-muted">{displayPriceLabel}</span>
            <span className={cn("bf-tabular font-mono text-[22px] font-semibold leading-none", displayChg !== null ? (displayChg >= 0 ? "text-brand-success" : "text-brand-danger") : "text-brand-text")}>{displayPrice !== null && displayPrice !== undefined ? money(displayPrice, locale) : EM_DASH}</span>
            {/* 无行情时不再渲染孤立的“—”涨跌幅占位 */}
            {displayChg !== null ? (
              <span className={cn("bf-tabular font-mono text-[11px] font-semibold", displayChg >= 0 ? "text-brand-success" : "text-brand-danger")}>
                {`${displayChg >= 0 ? "+" : ""}${displayChg.toFixed(2)}%`}
              </span>
            ) : null}
            <div className="ml-auto hidden min-w-0 shrink-0 items-center gap-2 text-right text-[10px] text-brand-text-muted xl:flex">
              <span className="flex items-center gap-1"><span>{t("Mark")}</span><span className="bf-tabular font-mono text-brand-text-secondary">{money(markPrice, locale)}</span></span>
              <span className="flex items-center gap-1"><span>{t("Index")}</span><span className="bf-tabular font-mono text-brand-text-secondary">{money(indexPrice, locale)}</span></span>
            </div>
          </div>
          <div className="hidden flex-wrap items-center gap-x-4 gap-y-1 text-[10px] text-brand-text-muted md:flex">
            <span>{t("Funding rate cap")} <span className="font-mono text-brand-text-secondary">{fundingRateCapPct}</span></span>
            {fundingCountdown ? <span>{t("Next funding")} <span className="font-mono text-brand-text-secondary">{fundingCountdown}</span></span> : null}
          </div>
        </header>


        {marketsLoading && markets.length === 0 ? <TableSkeleton rows={4} /> : null}
        {!marketsLoading && marketsError ? (
          <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-brand-danger/30 bg-brand-danger/5 p-4 text-sm text-brand-danger">
            <span>{t(marketsError)}</span>
            <Button size="sm" variant="outline" onClick={() => setReload((n) => n + 1)}>{t("Try again")}</Button>
          </div>
        ) : null}
        {!marketsLoading && !marketsError && markets.length === 0 ? (
          <EmptyState icon={Inbox} title={t("No live perpetual markets available")} action={<Button size="sm" variant="outline" onClick={() => setReload((n) => n + 1)}>{t("Try again")}</Button>} />
        ) : null}

        {markets.length > 0 ? (
          <>
            <div className="xl:hidden">
              {/* 左右双栏：左下单 + 右紧凑盘口（底边严格齐平），顶部加呼吸间距 */}
              <div data-testid="perp-mobile-workspace" className="compact-trade-form mt-1 grid grid-cols-[minmax(0,1.18fr)_minmax(0,1fr)] md:mt-2.5 items-stretch gap-2.5 border-t border-brand-border/40 px-3 pt-2 pb-2">
                {/* 左：移动端紧凑下单表单 */}
                <div className="flex min-w-0 flex-col">{signedOut ? guestOrderEntry : pendingOrderEntry ?? mobileOrderEntry}</div>

                <div role="region" aria-label={t("Reference depth")} className="flex min-w-0 flex-col text-[11px] tabular-nums">
                  {fundingCountdown ? (
                    <div className="mb-1 flex items-center justify-end gap-1 whitespace-nowrap text-right text-[10px] text-brand-text-muted md:hidden">
                      <span>{t("Next funding")}</span><span className="font-mono text-brand-text-secondary">{fundingCountdown}</span>
                    </div>
                  ) : null}
                  <div className="grid grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)] gap-1 border-b border-brand-border/60 px-1 pb-1 font-semibold leading-tight text-[10px] text-brand-text-muted">
                    <span>{t("Price")}<br />(USDT)</span>
                    <span className="text-right">{t("Quantity")}<br />({baseAsset})</span>
                  </div>
                  {(() => {
                    if (!mobileDepthBook) {
                      // No provider levels yet: show an explicit waiting/degraded
                      // state. A synthetic ladder here would be indistinguishable
                      // from a real book to anyone pricing an order from it.
                      return (
                        <div className="flex min-h-[140px] items-center justify-center px-2 text-center text-[11px] leading-snug text-brand-text-muted" role="status">
                          {liveDepth.state === "degraded" ? t("Order book is temporarily unavailable.") : t("Waiting for the order book…")}
                        </div>
                      );
                    }
                    // Aggregate the raw provider ladder into the selected bucket.
                    // Rendering the raw rows printed the same price several times
                    // (0.15, 0.15, 0.15) and six-to-eight decimal sizes, which made
                    // the depth look deeper than it is and hid the spread. The
                    // desktop book already aggregates; the phone now matches it.
                    const bookStep = Number(effectiveDepthStep);
                    const bookDecimals = Math.max(0, Math.min(8, (effectiveDepthStep.split(".")[1] || "").length));
                    const sizeDecimals = bookDecimals >= 2 ? 5 : bookDecimals === 1 ? 4 : 2;
                    const asks = aggregateLevels(mobileDepthBook.asks, "ask", bookStep, 6).reverse();
                    const bids = aggregateLevels(mobileDepthBook.bids, "bid", bookStep, 6);
                    let max = 0;
                    for (const [, q] of [...asks, ...bids]) { const n = Number(q); if (n > max) max = n; }
                    const fmtPrice = (v: unknown) => (
                      v === undefined || v === null || v === "" || !Number.isFinite(Number(v))
                        ? "—"
                        : Number(v).toLocaleString("en-US", { minimumFractionDigits: bookDecimals, maximumFractionDigits: bookDecimals })
                    );
                    const fmtSize = (v: unknown) => formatBookSize(v as string | number, sizeDecimals);
                    const selectDepthPrice = (p: number, direction?: "buy" | "sell") => {
                      if (signedOut || orderLock.current || currentSavedOrder?.intent || currentSavedOrder?.invalid) return;
                      setOrderType("limit");
                      if (direction) setSide(direction);
                      setPrice(String(p));
                    };
                    const renderDepthRow = (row: [string, string], side: "ask" | "bid") => (
                      <button key={row[0]} type="button" data-side={side}
                        disabled={!canSelectDepthPrice}
                        aria-label={`${t(side === "ask" ? "Sell" : "Buy")} ${fmtPrice(row[0])}`}
                        onClick={() => selectDepthPrice(Number(row[0]), side === "ask" ? "sell" : "buy")}
                        className="relative grid h-[21px] w-full grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)] items-center gap-1 px-1 font-mono leading-none hover:brightness-125 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-brand-accent disabled:cursor-default">
                        <span aria-hidden="true" className={cn("absolute inset-y-0 right-0", side === "ask" ? "bg-brand-danger/[0.12]" : "bg-brand-success/[0.12]")} style={{ width: `${max ? Number(row[1]) / max * 100 : 0}%` }} />
                        <span className={cn("relative text-left", side === "ask" ? "text-brand-danger" : "text-brand-success")}>{fmtPrice(row[0])}</span>
                        <span className="relative text-right text-brand-text-secondary">{fmtSize(row[1])}</span>
                      </button>
                    );
                    return (
                      <>
                        {depthView !== "bids" ? <div data-testid="perp-mobile-asks">{asks.map((r) => renderDepthRow(r, "ask"))}</div> : null}
                        <button type="button" disabled={!canSelectDepthPrice || depthMid === undefined}
                          onClick={() => { if (depthMid !== undefined) selectDepthPrice(depthMid); }}
                          className="my-1 flex min-h-7 w-full flex-wrap items-center justify-between gap-x-1 border-y border-brand-border/60 px-1 text-left disabled:cursor-default">
                          <span className="text-[10px] text-brand-text-muted">{displayPriceLabel}</span>
                          <span className="font-mono text-[13px] font-bold text-brand-text">{fmtPrice(depthMid)}</span>
                        </button>
                        {depthView !== "asks" ? <div data-testid="perp-mobile-bids">{bids.map((r) => renderDepthRow(r, "bid"))}</div> : null}
                      </>
                    );
                  })()}

                  {/* 底部：多空比例条 + 精度 Select + 盘口切换（mt-auto 推底对齐左栏开空按钮） */}
                  <div className="mt-auto space-y-1 pt-1">
                    {depthRatio ? (
                      <div className="flex items-center justify-between text-[10px] tabular-nums">
                        <span className="text-brand-success">{depthRatio.bidPct.toFixed(2)}%</span>
                        <div className="mx-1.5 h-1 flex-1 overflow-hidden rounded-full bg-brand-danger/40">
                          <div className="h-full bg-brand-success" style={{ width: `${depthRatio.bidPct}%` }} />
                        </div>
                        <span className="text-brand-danger">{depthRatio.askPct.toFixed(2)}%</span>
                      </div>
                    ) : null}
                    <div className="flex items-center justify-between gap-1">
                      <select aria-label={t("Order book precision")} value={effectiveDepthStep}
                        onChange={(event) => setDepthStep(event.target.value as DepthPrecision)}
                        className="h-8 min-w-0 max-w-[55%] rounded-md border border-brand-border bg-brand-surface-2 px-0.5 text-[10px] text-brand-text">
                        {depthOptions.map((step) => <option key={step} value={step}>{step}</option>)}
                      </select>
                      <div role="group" aria-label={t("Order book view")} className="flex shrink-0 gap-px rounded-md border border-brand-border bg-brand-surface-2 p-px">
                        {([["both", "☰", "Both sides"], ["asks", "△", "Asks only"], ["bids", "▽", "Bids only"]] as const).map(([mode, glyph, label]) => (
                          <button key={mode} type="button" aria-label={t(label)} aria-pressed={depthView === mode} onClick={() => setDepthView(mode)}
                            className={cn("h-7 w-[21px] rounded text-[10px] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-brand-accent", depthView === mode ? "bg-brand-surface-hover text-brand-text" : "text-brand-text-muted")}>{glyph}</button>
                        ))}
                      </div>
                    </div>
                  </div>
                </div>
              </div>

              {/* 持仓 / 委托（下方全宽）：分段页签已含持仓明细 */}
              {!signedOut ? <div className="flex flex-1 flex-col">
                <div className="px-4">{actionFeedbackView}</div>
                {mobilePositionsAndOrders}
              </div> : null}
            </div>

            <div data-testid="perp-desktop-terminal" className="hidden min-w-0 gap-3 xl:grid xl:grid-cols-[minmax(0,1.65fr)_minmax(300px,320px)_minmax(350px,370px)] xl:items-stretch">
              <section aria-label={t("Chart")} className="min-w-0 overflow-hidden rounded-xl border border-brand-border bg-brand-surface xl:min-h-[500px]">
                <KlinePanel symbol={selectedMarket?.symbol ?? symbol ?? "BTCUSDT"} height={468} />
              </section>
              <section aria-label={t("Reference depth")} className="min-w-[300px] overflow-hidden rounded-xl">
                <div className="h-full min-h-[500px]"><OrderBookDepth mid={depthMid} book={displayBook} streamState={liveDepth.state} baseAsset={baseAsset} levels={8} compact midLabel={displayPriceLabel} hideHeading onPriceSelect={canSelectDepthPrice ? (selectedPrice, selectedSide) => { if (orderLock.current) return; setOrderType("limit"); if (selectedSide) setSide(selectedSide); setPrice(String(selectedPrice)); } : undefined} /></div>
              </section>
              <section aria-label={t("Place order")} className="min-w-[350px] overflow-hidden rounded-xl border border-brand-border bg-brand-surface">
                <div className="max-h-[500px] overflow-y-auto overscroll-contain">{signedOut ? guestOrderEntry : pendingOrderEntry ?? orderEntryCard}</div>
              </section>
              {!signedOut ? <div className="col-span-full min-w-0">{actionFeedbackView}{historyCard}</div> : null}
            </div>
          </>
        ) : null}
      </div>

      {/* 交易对选择弹窗：深色抽屉，搜索 + 遍历 markets */}
      <MarketPickerDialog
        open={symbolPickerOpen}
        onOpenChange={setSymbolPickerOpen}
        description={t("Choose a perpetual contract symbol")}
        emptyLabel={t("No matching market")}
        activeId={selectedMarket?.symbol}
        items={markets.map((m) => ({
          id: m.symbol,
          label: m.symbol,
          price: m.index_price != null && Number(m.index_price) > 0 ? money(Number(m.index_price), locale) : null,
          changePct: null,
          quoteVolume: null,
        }))}
        onSelect={(sym) => { if (!orderLock.current) setSymbol(sym); }}
      />

      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogPortal>
          <DialogOverlay className="term-chart-overlay" />
          <DialogContent className="term-chart-dialog" aria-label={`${t("Chart")} — ${selectedMarket?.symbol ?? "BTCUSDT"}`}>
            <div className="flex flex-wrap items-center justify-between gap-2 pb-2 pr-8">
              <DialogTitle className="text-sm font-bold">{t("Chart")} — {selectedMarket?.symbol ?? "BTCUSDT"}</DialogTitle>
              <DialogDescription className="text-xs text-brand-text-muted">{t("Perpetual contract candlestick chart")}</DialogDescription>
            </div>
            <DialogClose className="term-chart-dialog__close" aria-label={t("Close")}>×</DialogClose>
            {/* Explicit height: an auto-height dialog measured 30px and left the
                chart with no drawing surface at all. */}
            <KlinePanel symbol={selectedMarket?.symbol ?? symbol ?? "BTCUSDT"} height={480} />
          </DialogContent>
        </DialogPortal>
      </Dialog>

      {/* The chart and the scroll area are flex siblings, so the chart never covers a tab or a form control. */}
      {chartDock ? createPortal(<ChartDrawer symbol={selectedMarket?.symbol ?? "BTC/USDT"} marketType="perpetual" inFlow />, chartDock) : null}
    </>
  );
}

