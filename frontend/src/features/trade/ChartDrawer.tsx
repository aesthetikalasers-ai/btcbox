import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { AreaSeries, CandlestickSeries, ColorType, createChart, type IChartApi, type ISeriesApi, type UTCTimestamp } from "lightweight-charts";
import { ChevronDown, ChevronUp, Maximize2, TrendingUp } from "lucide-react";
import { useI18n } from "../../lib/i18n";
import { cn } from "../../lib/utils";
import { getKlines, type MarketCandle } from "../../lib/api";
import { CHART_THEME } from "../../lib/chartTheme";

type Snap = "collapsed" | "expanded";
type TimeframeKey = "Line" | "15m" | "1h" | "4h" | "1d";

// Binance-style compact timeframe set (分时 / 15m / 1H / 4H / 1D). The line chart
// ("分时") is rendered as an area series; every other key maps directly onto the
// backend kline interval.
const TIMEFRAMES: Array<{ key: TimeframeKey; interval: string; label: string }> = [
  { key: "Line", interval: "1m", label: "Line" },
  { key: "15m", interval: "15m", label: "15m" },
  { key: "1h", interval: "1h", label: "1H" },
  { key: "4h", interval: "4h", label: "4H" },
  { key: "1d", interval: "1d", label: "1D" },
];

// The perpetual drawer snaps to 3/7 of the viewport.
// Preserve the existing 50% snap for the separate spot layout.
const HEADER_H = 44;
const EXPANDED_DVH = 50;
const PERPETUAL_EXPANDED_RATIO = 3 / 7;
const MAX_DVH = 75;

/** Resolve dvh-based heights to px against the current viewport. */
function snapHeights(perpetual = false): { collapsed: number; expanded: number; max: number } {
  const vh = typeof window !== "undefined" ? window.innerHeight : 800;
  return {
    collapsed: HEADER_H,
    expanded: Math.round(vh * (perpetual ? PERPETUAL_EXPANDED_RATIO : EXPANDED_DVH / 100)),
    max: Math.round((vh * MAX_DVH) / 100),
  };
}

/**
 * Bottom K-line drawer. Tap or drag between the 44px bar and the expanded band.
 * Candlesticks are rendered with lightweight-charts v5 from the BTCBOX candle API.
 */
export function ChartDrawer({ symbol = "BTC/USDT", marketType = "perpetual", open, onOpenChange, inline = false }: { symbol?: string; marketType?: "spot" | "perpetual"; open?: boolean; onOpenChange?: (open: boolean) => void; inline?: boolean }) {
  const { t } = useI18n();
  const [snap, setSnap] = useState<Snap>("collapsed");
  const [timeframe, setTimeframe] = useState<TimeframeKey>("Line");
  const [dragHeight, setDragHeight] = useState<number | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [candles, setCandles] = useState<MarketCandle[]>([]);
  const [chartLoading, setChartLoading] = useState(true);
  const [chartError, setChartError] = useState("");
  const [retryTick, setRetryTick] = useState(0);

  const pairSymbol = useMemo(() => {
    const normalized = symbol.replace(/[^A-Z0-9]/gi, "").toUpperCase();
    return normalized.endsWith("USDT") ? normalized : normalized + "USDT";
  }, [symbol]);
  const chartInterval = timeframe === "Line" ? "1m" : timeframe;

  useEffect(() => {
    if (inline) return;
    if (open === true) setSnap("expanded");
    else if (open === false) setSnap("collapsed");
  }, [open, inline]);

  const perpetual = marketType === "perpetual";
  const [heights, setHeights] = useState(() => snapHeights(perpetual));
  useEffect(() => {
    if (inline) return;
    const updateHeights = () => setHeights(snapHeights(perpetual));
    window.addEventListener("resize", updateHeights);
    return () => window.removeEventListener("resize", updateHeights);
  }, [inline, perpetual]);
  const chartVisible = inline ? open === true : snap === "expanded";
  // Keep the active pointer target mounted until the gesture ends.
  const collapsed = snap === "collapsed";
  const renderedHeight = dragHeight ?? heights[snap];

  const containerRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const seriesRef = useRef<ISeriesApi<"Candlestick"> | ISeriesApi<"Area"> | null>(null);
  const dragRef = useRef<{ pointerId: number; startY: number; startHeight: number; moved: boolean } | null>(null);
  const suppressTap = useRef(false);

  // Create chart once.
  useEffect(() => {
    const node = containerRef.current;
    if (!node) return;
    const chart = createChart(node, {
      autoSize: true,
      layout: {
        attributionLogo: false,
        background: { type: ColorType.Solid, color: CHART_THEME.background },
        textColor: CHART_THEME.text,
        fontSize: 11,
        fontFamily: "Inter",
      },
      grid: { vertLines: { color: CHART_THEME.grid }, horzLines: { color: CHART_THEME.grid } },
      rightPriceScale: { borderColor: CHART_THEME.border },
      timeScale: { borderColor: CHART_THEME.border, timeVisible: true, secondsVisible: false, rightOffset: 6, minBarSpacing: 5 },
      handleScroll: { vertTouchDrag: false, horzTouchDrag: true },
      handleScale: { pinch: true },
      crosshair: {
        mode: 1,
        vertLine: { color: "rgba(162,176,190,0.4)", width: 1, style: 3, labelBackgroundColor: "#1B2936" },
        horzLine: { color: "rgba(162,176,190,0.4)", width: 1, style: 3, labelBackgroundColor: "#1B2936" },
      },
    });
    chartRef.current = chart;
    return () => { chart.remove(); chartRef.current = null; seriesRef.current = null; };
  }, []);

  const shouldLoad = !inline || chartVisible;

  // Load only provider-verified candles. An unavailable/empty response is
  // rendered as an explicit error state; this component never creates sample data.
  useEffect(() => {
    if (!shouldLoad) return;
    let cancelled = false;
    const controller = new AbortController();
    setChartLoading(true);
    setChartError("");
    setCandles([]);
    getKlines(pairSymbol, chartInterval, controller.signal)
      .then((rows) => { if (!cancelled) setCandles(rows); })
      .catch((reason: unknown) => {
        if (cancelled || (reason instanceof Error && reason.name === "AbortError")) return;
        setCandles([]);
        setChartError(reason instanceof Error ? reason.message : "Chart data is temporarily unavailable.");
      })
      .finally(() => { if (!cancelled) setChartLoading(false); });
    return () => { cancelled = true; controller.abort(); };
  }, [pairSymbol, chartInterval, retryTick, shouldLoad]);

  // Refresh while the mobile chart is expanded. Requests are serialized and
  // aborted on close, pair change, or unmount.
  useEffect(() => {
    if (!chartVisible) return;
    let cancelled = false;
    let refreshing = false;
    let pending: AbortController | undefined;
    const refresh = () => {
      if (cancelled || refreshing) return;
      refreshing = true;
      const controller = new AbortController();
      pending = controller;
      getKlines(pairSymbol, chartInterval, controller.signal)
        .then((rows) => { if (!cancelled) { setCandles(rows); setChartError(""); } })
        .catch((reason: unknown) => {
          if (cancelled || (reason instanceof Error && reason.name === "AbortError")) return;
          setCandles([]);
          setChartError(reason instanceof Error ? reason.message : "Chart data is temporarily unavailable.");
        })
        .finally(() => { refreshing = false; });
    };
    const timer = window.setInterval(refresh, 30000);
    return () => { cancelled = true; pending?.abort(); window.clearInterval(timer); };
  }, [pairSymbol, chartInterval, chartVisible]);
  // (Re)build series + data when candles or timeframe change.
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    if (seriesRef.current) { chart.removeSeries(seriesRef.current); seriesRef.current = null; }
    if (!candles.length) return;
    const data = candles
      .map((c) => ({ time: Math.floor(c.time) as UTCTimestamp, open: c.open, high: c.high, low: c.low, close: c.close }))
      .sort((a, b) => Number(a.time) - Number(b.time));
    if (timeframe === "Line") {
      const series = chart.addSeries(AreaSeries, {
        lineColor: CHART_THEME.up,
        topColor: "rgba(14,203,129,0.28)",
        bottomColor: "rgba(14,203,129,0.0)",
        lineWidth: 2,
        priceLineVisible: true,
        lastValueVisible: true,
      });
      series.setData(data.map((d) => ({ time: d.time, value: d.close })));
      seriesRef.current = series;
    } else {
      const series = chart.addSeries(CandlestickSeries, {
        upColor: CHART_THEME.up, downColor: CHART_THEME.down,
        borderVisible: false, wickUpColor: CHART_THEME.up, wickDownColor: CHART_THEME.down,
      });
      series.setData(data);
      seriesRef.current = series;
    }
    chart.timeScale().fitContent();
  }, [candles, timeframe]);

  const nearestSnap = useCallback((height: number): Snap => {
    const hs = snapHeights(perpetual);
    return height - hs.collapsed < (hs.expanded - hs.collapsed) / 2 ? "collapsed" : "expanded";
  }, [perpetual]);

  const onPointerDown = (e: ReactPointerEvent<HTMLElement>) => {
    if (!e.isPrimary || e.button !== 0 || dragRef.current) return;
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch { return; }
    suppressTap.current = false;
    dragRef.current = { pointerId: e.pointerId, startY: e.clientY, startHeight: renderedHeight, moved: false };
    setIsDragging(true);
  };
  const onPointerMove = (e: ReactPointerEvent<HTMLElement>) => {
    const d = dragRef.current;
    if (!d || d.pointerId !== e.pointerId) return;
    const dy = d.startY - e.clientY;
    if (!d.moved && Math.abs(dy) < 7) return;
    d.moved = true;
    const hs = snapHeights(perpetual);
    setDragHeight(Math.max(hs.collapsed, Math.min(hs.max, d.startHeight + dy)));
  };
  const endDrag = (e: ReactPointerEvent<HTMLElement>, cancelled: boolean) => {
    const d = dragRef.current;
    if (!d || d.pointerId !== e.pointerId) return;
    dragRef.current = null;
    setIsDragging(false);
    setDragHeight(null);
    const dy = d.startY - e.clientY;
    const moved = d.moved || Math.abs(dy) >= 7;
    if (cancelled || !moved) return;
    suppressTap.current = true;
    const nextSnap = nearestSnap(d.startHeight + dy);
    setSnap(nextSnap);
    onOpenChange?.(nextSnap === "expanded");
  };
  const pointerHandlers = {
    onPointerMove,
    onPointerUp: (event: ReactPointerEvent<HTMLElement>) => endDrag(event, false),
    onPointerCancel: (event: ReactPointerEvent<HTMLElement>) => endDrag(event, true),
    onLostPointerCapture: (event: ReactPointerEvent<HTMLElement>) => endDrag(event, true),
  };

  const toggleCollapse = (event?: React.MouseEvent) => {
    if (suppressTap.current && event?.detail) { suppressTap.current = false; return; }
    suppressTap.current = false;
    const next = collapsed ? "expanded" : "collapsed";
    setSnap(next);
    onOpenChange?.(next === "expanded");
  };

  const chartBody = (visible: boolean) => (
    <div className="relative min-h-0 flex-1">
      <div ref={containerRef} className="absolute inset-0" />
      {visible && marketType === "perpetual" && candles[candles.length - 1]?.source ? (
        <div className="pointer-events-none absolute left-2 top-1 z-10 rounded bg-black/55 px-1.5 py-0.5 text-[9px] text-brand-text-muted">
          {t("Source")}: {candles[candles.length - 1].source} · {new Date(candles[candles.length - 1].time * 1000).toLocaleTimeString()}
        </div>
      ) : null}
      {visible && (chartLoading ? (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center text-xs text-brand-text-muted" role="status">{t("Loading…")}</div>
      ) : chartError ? (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-brand-surface/80 px-4 text-center text-xs text-brand-danger" role="alert">
          <span>{t(chartError)}</span>
          <button type="button" className="min-h-9 rounded-md border border-brand-border px-3 text-brand-text" onClick={() => setRetryTick((value) => value + 1)}>{t("Retry")}</button>
        </div>
      ) : !candles.length ? (
        <div className="absolute inset-0 flex items-center justify-center px-4 text-center text-xs text-brand-text-muted" role="status">{t("No verified candle data is available for this market.")}</div>
      ) : null)}
    </div>
  );

  if (inline) return (
    <section id="trade-mobile-chart" className="spot-mobile-chart" aria-label={t("Price chart")} hidden={!chartVisible}>
      <div className="spot-mobile-timeframes" role="group" aria-label={t("Chart")}>
        {TIMEFRAMES.map((tf) => (
          <button key={tf.key} type="button" aria-pressed={timeframe === tf.key} onClick={() => setTimeframe(tf.key)}>
            {tf.key === "Line" ? t("Line") : tf.label}
          </button>
        ))}
      </div>
      {chartBody(chartVisible)}
    </section>
  );

  return (
    <div {...pointerHandlers} className={cn("trade-drawer-root", marketType === "perpetual" ? "trade-drawer-root--perpetual" : "trade-drawer-root--spot", isDragging && "is-dragging")} role="region" aria-label={t("Price chart")}>
      <div
        className={cn(
          "trade-drawer-panel",
          perpetual && "!rounded-none",
          collapsed && !perpetual && "border-t-2 border-brand-accent/50 shadow-[0_-6px_20px_rgba(0,0,0,0.5),inset_0_1px_0_0_rgba(14,203,129,0.35)] bg-gradient-to-r from-brand-surface via-brand-surface-2 to-brand-surface"
        )}
        style={{ height: renderedHeight }}
      >
        {/* Collapsed bar — single tap target showing the pair + chart label with enhanced visual affordance. */}
        {collapsed ? (
          <button
            type="button"
            onClick={toggleCollapse}
            onPointerDown={perpetual ? onPointerDown : undefined}
            aria-expanded={false}
            className="group relative trade-drawer-grip flex h-11 w-full shrink-0 select-none items-center justify-between px-3.5 text-[13px] text-brand-text transition-colors hover:bg-brand-surface-hover/60 active:bg-brand-surface-hover"
            aria-label={t("Expand chart")}
          >
            {/* Top pill drag handle indicator */}
            <span className="pointer-events-none absolute left-1/2 top-1 h-1 w-9 -translate-x-1/2 rounded-full bg-brand-text-muted/40 transition-colors group-hover:bg-brand-accent/70" />
            
            <div className="flex min-w-0 flex-1 items-center gap-2 pt-1">
              <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-brand-accent/30 bg-brand-accent/15 text-brand-accent shadow-sm">
                <TrendingUp className="h-3.5 w-3.5" />
              </span>
              <span className="truncate font-semibold tracking-tight text-brand-text">
                {pairSymbol} {marketType === "spot" ? t("Spot") : t("Perpetual")} {t("Chart")}
              </span>
            </div>

            <div className="ml-2 flex shrink-0 items-center gap-1.5 pt-1">
              <span className="inline-flex items-center gap-1 rounded-full border border-brand-accent/40 bg-brand-accent/15 px-2.5 py-0.5 text-[11px] font-bold text-brand-accent shadow-sm transition-transform group-hover:scale-105">
                <ChevronUp className="h-3.5 w-3.5 stroke-[2.5]" />
                <span>{t("Expand")}</span>
              </span>
            </div>
          </button>
        ) : (
          <>
            {/* Thin drag indicator strip. */}
            <div
              className={cn("trade-drawer-handle trade-drawer-grip flex shrink-0 select-none items-center justify-center", perpetual ? "relative z-20 h-3" : "h-1")}
              onPointerDown={onPointerDown}
              aria-hidden="true"
            >
              <span className="pointer-events-none h-0.5 w-8 rounded-full bg-brand-border" />
            </div>
            {/* Single-line header: title + timeframe pills + fullscreen/collapse. */}
            {/* Single-line header: title + timeframe pills + fullscreen/collapse.
                The title itself is a tap target so the sheet closes on a second
                tap of the same label the user opened it with. */}
            <div className="flex h-7 shrink-0 select-none items-center gap-2 px-3 text-[11px]">
              <button
                type="button"
                onClick={toggleCollapse}
                onPointerDown={perpetual ? onPointerDown : undefined}
                className="trade-drawer-grip flex min-w-0 flex-1 items-center gap-1 text-left font-semibold text-[#eaecef]"
                aria-expanded={true}
                aria-label={t("Collapse chart")}
              >
                <span className="min-w-0 truncate">{pairSymbol} {marketType === "spot" ? t("Spot") : t("Perpetual")} {t("Chart")}</span>
                <ChevronDown className="h-3 w-3 shrink-0 text-brand-text-muted" />
              </button>
              <div className="flex shrink-0 items-center gap-0.5">
                {TIMEFRAMES.map((tf) => (
                  <button
                    key={tf.key}
                    type="button"
                    aria-pressed={timeframe === tf.key}
                    onClick={() => setTimeframe(tf.key)}
                    className={cn(
                      "rounded px-1.5 py-0.5 font-medium transition-colors",
                      timeframe === tf.key ? "bg-[#0ecb81]/15 text-[#0ecb81]" : "text-brand-text-muted hover:text-brand-text-secondary",
                    )}
                  >
                    {tf.key === "Line" ? t("Line") : tf.label}
                  </button>
                ))}
              </div>
              {!perpetual ? <button type="button" aria-label={t("Fullscreen chart")} onClick={toggleCollapse}
                className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-brand-text-muted hover:bg-brand-surface-hover hover:text-brand-text">
                <Maximize2 className="h-3.5 w-3.5" />
              </button> : null}
              {!perpetual ? <button type="button" aria-label={t("Collapse chart")} onClick={toggleCollapse}
                className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-brand-text-muted hover:bg-brand-surface-hover hover:text-brand-text">
                <ChevronDown className="h-4 w-4" />
              </button> : null}
            </div>
          </>
        )}

        {chartBody(!collapsed)}
      </div>
    </div>
  );
}
