import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { ChevronDown, Search, SlidersHorizontal, Star } from "lucide-react";
import { TokenIcon } from "../../components/ui/TokenIcon";
import type { MarketTicker } from "../../lib/api";
import { assetNameLabel, getAssetName } from "../../lib/marketData";
import { useI18n, localeTags } from "../../lib/i18n";
import { startPublicMarketPolling } from "../../lib/publicMarketPolling";
import { normalizeMarketQuery, positiveQuoteTurnover } from "../../lib/marketPairPresentation";

type SortKey = "volume" | "change" | "price";
type MarketFilter = "all" | "hot" | "favorites" | "gainers" | "losers";

const tradeSymbol = (symbol: string) => (symbol.endsWith("USDT") ? symbol : `${symbol}USDT`);

const MARKET_SEARCH_ID = "market-pair-search";

const fmtPrice = (value: number, locale: string) =>
  new Intl.NumberFormat(locale, {
    minimumFractionDigits: 2,
    maximumFractionDigits: value >= 1 ? 2 : 8,
  }).format(value);

const fmtChange = (value: number, locale: string) =>
  `${value > 0 ? "+" : ""}${value.toLocaleString(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}%`;

const FAVORITES_KEY = "btcbox.market-favorites";

const fmtTurnover = (raw: string, locale: string) => {
  const amount = positiveQuoteTurnover(raw);
  return amount > 0 ? new Intl.NumberFormat(locale, { notation:"compact", maximumFractionDigits:2 }).format(amount) : "—";
};

/**
 * High-density professional data table.
 *
 * Layout notes:
 * - A real <table> with `table-fixed` locks column widths, so ticking prices
 *   never reflow the row (the reason every numeric cell uses tabular-nums).
 * - Mobile drops the 24h-amount column and the chart shortcut; the trade CTA
 *   stays because it is the primary action on a phone.
 */
function MarketTable({ markets, locale, loading, error, emptyMessage, favorites, onToggleFavorite, onOpenChart, sort, onSort }: {
  markets: MarketTicker[];
  locale: string;
  loading: boolean;
  error: string;
  emptyMessage: string;
  favorites: string[];
  onToggleFavorite: (sym: string) => void;
  onOpenChart: (sym: string) => void;
  sort: SortKey;
  onSort: (key: SortKey) => void;
}) {
  const { t } = useI18n();

  if (loading && markets.length === 0) {
    return (
      <div className="overflow-hidden rounded-xl border border-brand-border bg-brand-surface" role="status" aria-label={t("Loading markets")}>
        {Array.from({ length: 6 }).map((_, index) => (
          <div key={index} className="flex items-center gap-3 border-b border-brand-border-subtle px-3 py-3 last:border-b-0">
            <div className="h-7 w-7 animate-pulse rounded-full bg-brand-surface-hover" />
            <div className="min-w-0 flex-1">
              <div className="h-3.5 w-20 animate-pulse rounded bg-brand-surface-hover" />
              <div className="mt-1.5 h-2.5 w-12 animate-pulse rounded bg-brand-surface-2" />
            </div>
            <div className="h-3.5 w-16 animate-pulse rounded bg-brand-surface-hover" />
            <div className="h-6 w-14 animate-pulse rounded-md bg-brand-surface-hover" />
          </div>
        ))}
      </div>
    );
  }

  // The existing header reports the outage; do not show old quotes or imply
  // that there are no listed pairs when a snapshot could not be validated.
  if (error) return null;

  if (markets.length === 0) {
    return (
      <div className="border-t border-brand-border/65 px-4 py-8 text-center text-[13px] text-brand-text-muted" role="status">
        {t(emptyMessage)}
      </div>
    );
  }

  return (
    <>
      <div className="-mx-4 overflow-hidden border-y border-brand-border/70 sm:-mx-5 md:mx-0 md:rounded-xl md:border">
      {/* Phone: link spans the quote; the 44px star is its own control. */}
      <div data-testid="mobile-market-list" className="md:hidden">
        <div className="flex items-center border-b border-brand-border/70 bg-brand-surface-2/70 pl-3 pr-1 text-[11px] font-medium text-brand-text-secondary">
          <div className="market-mobile-grid min-w-0 flex-1 py-2.5">
            <span>{t("Pair")}</span><span className="text-right">{t("Last price")}</span><span className="text-right">{t("24h change")}</span>
          </div>
          <span aria-hidden="true" className="w-11 shrink-0"/>
        </div>
        {markets.map(market=>{
          const direction=market.chg>0?"up":market.chg<0?"down":"flat";
          const isFavorite=favorites.includes(market.sym);
          return <div key={market.sym} className="flex items-center border-b border-brand-border/50 pl-3 pr-1 last:border-b-0">
            <Link to={"/trade/"+tradeSymbol(market.sym)} className="market-mobile-grid min-h-[3.65rem] min-w-0 flex-1 py-1.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-brand-accent/60 active:bg-brand-surface-2">
              <span className="flex min-w-0 items-center gap-1.5 min-[360px]:gap-2">
                <span aria-hidden="true" className="shrink-0"><TokenIcon symbol={market.sym} className="size-6 min-[360px]:size-7"/></span>
                <span className="min-w-0">
                  <span className="flex min-w-0 flex-col leading-tight min-[400px]:flex-row min-[400px]:items-baseline min-[400px]:gap-0.5">
                    <span className="truncate text-sm font-semibold text-brand-text">{market.sym}</span>
                    <span className="shrink-0 text-[10px] text-brand-text-muted">/USDT</span>
                  </span>
                  <span className="mt-0.5 hidden truncate text-[11px] leading-tight text-brand-text-muted min-[400px]:block">{assetNameLabel(market.sym,t)}</span>
                </span>
              </span>
              <span className="min-w-0 text-right market-price text-[13px] tabular-nums leading-tight text-brand-text [overflow-wrap:anywhere] min-[360px]:text-[15px]">{fmtPrice(market.price,locale)}</span>
              <span className="market-change-chip justify-self-end" data-direction={direction}>{fmtChange(market.chg,locale)}</span>
            </Link>
            <button type="button" aria-label={t(isFavorite?"Remove from favorites":"Add to favorites")+" "+market.sym}
              aria-pressed={isFavorite} onClick={()=>onToggleFavorite(market.sym)}
              className="grid size-11 shrink-0 place-items-center rounded-lg text-brand-text-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-brand-accent/60 active:bg-brand-surface-2">
              <Star aria-hidden="true" className={"size-4 "+(isFavorite?"fill-brand-accent text-brand-accent":"")}/>
            </button>
          </div>;
        })}
      </div>

      {/* Desktop: fixed-column table. */}
      <table data-testid="desktop-market-table" className="hidden w-full table-fixed border-collapse md:table">
        <thead>
          <tr className="border-b border-brand-border/70 bg-brand-surface-2 text-xs font-medium text-brand-text-secondary">
            <th scope="col" className="w-[23%] px-3 py-2 text-left font-medium">{t("Pair")}</th>
            <th scope="col" aria-sort={sort==="price"?"descending":undefined} className="w-[16%] px-1 py-2 text-right font-medium">
              <button type="button" onClick={() => onSort("price")} className={`inline-flex items-center gap-1 transition-colors duration-200 hover:text-brand-text ${sort === "price" ? "text-brand-accent" : ""}`}>
                {t("Last price")}{sort==="price"?<ChevronDown aria-hidden="true" className="size-3 shrink-0"/>:null}
              </button>
            </th>
            <th scope="col" aria-sort={sort==="change"?"descending":undefined} className="w-[12%] px-3 py-2 text-right font-medium">
              <button type="button" onClick={() => onSort("change")} className={`inline-flex items-center gap-1 transition-colors duration-200 hover:text-brand-text ${sort === "change" ? "text-brand-accent" : ""}`}>
                {t("24h change")}{sort==="change"?<ChevronDown aria-hidden="true" className="size-3 shrink-0"/>:null}
              </button>
            </th>
            <th scope="col" className="w-[11%] px-3 py-2 text-right font-medium">{t("24h high")}</th>
            <th scope="col" className="w-[11%] px-3 py-2 text-right font-medium">{t("24h low")}</th>
            <th scope="col" aria-sort={sort==="volume"?"descending":undefined} className="w-[14%] px-3 py-2 text-right font-medium">
              <button type="button" onClick={() => onSort("volume")} className={"inline-flex items-center gap-1 "+(sort==="volume"?"text-brand-accent":"hover:text-brand-text")}>{t("24h turnover (USDT)")}{sort==="volume"?<ChevronDown aria-hidden="true" className="size-3 shrink-0"/>:null}</button>
            </th>
            <th scope="col" className="w-[13%] px-3 py-2 text-right font-medium">{t("Action")}</th>
          </tr>
        </thead>
        <tbody>
          {markets.map((market) => {
            const direction=market.chg>0?"up":market.chg<0?"down":"flat";
            const isFavorite = favorites.includes(market.sym);
            return (
              <tr key={market.sym} className="border-b border-brand-border/50 last:border-b-0 transition-colors duration-200 hover:bg-brand-surface-2">
                <td className="px-3 py-2.5">
                  <div className="flex min-w-0 items-center gap-2">
                    <TokenIcon symbol={market.sym} className="h-5 w-5 shrink-0" />
                    <Link to={`/trade/${tradeSymbol(market.sym)}`} className="min-w-0">
                      <div className="flex items-baseline gap-1 min-w-0">
                        <span className="block truncate text-[13px] font-bold leading-tight text-brand-text">{market.sym}</span>
                        <span className="text-[10px] font-medium text-brand-text-muted shrink-0">/USDT</span>
                      </div>
                      <span className="block truncate text-[10px] leading-tight text-brand-text-muted">{assetNameLabel(market.sym, t)}</span>
                    </Link>
                    <button
                      type="button"
                      aria-label={`${t(isFavorite ? "Remove from favorites" : "Add to favorites")} ${market.sym}`}
                      aria-pressed={isFavorite}
                      onClick={() => onToggleFavorite(market.sym)}
                      className="hidden h-6 w-6 shrink-0 items-center justify-center rounded text-brand-text-disabled transition-colors duration-200 hover:text-brand-accent md:flex"
                    >
                      <Star className={`h-3.5 w-3.5 ${isFavorite ? "fill-brand-accent text-brand-accent" : ""}`} />
                    </button>
                  </div>
                </td>
                <td className="px-1 py-2.5 text-right">
                  <span className="market-price text-base tabular-nums text-brand-text">{fmtPrice(market.price, locale)}</span>
                </td>
                <td className="px-3 py-2.5 text-right">
                  <span className="market-change-chip min-w-16" data-direction={direction}>
                    {fmtChange(market.chg, locale)}
                  </span>
                </td>
                <td className="px-3 py-2.5 text-right">
                  <span className="text-xs tabular-nums text-brand-text-secondary">{fmtPrice(market.high, locale)}</span>
                </td>
                <td className="px-3 py-2.5 text-right">
                  <span className="text-xs tabular-nums text-brand-text-secondary">{fmtPrice(market.low, locale)}</span>
                </td>
                <td className="px-3 py-2.5 text-right">
                  <span className="text-xs tabular-nums text-brand-text-secondary">{fmtTurnover(market.vol,locale)}</span>
                </td>
                <td className="px-3 py-2.5">
                  <div className="flex items-center justify-end gap-1">
                    <button
                      type="button"
                      onClick={() => onOpenChart(market.sym)}
                      aria-label={`${market.sym} ${t("Chart")}`}
                      className="flex h-7 w-7 items-center justify-center rounded text-brand-text-muted transition-colors duration-200 hover:bg-brand-surface-hover hover:text-brand-text"
                    >
                      <svg viewBox="0 0 16 16" className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
                        <path d="M2 12V4M6 12V7M10 12V2M14 12V9" strokeLinecap="round" />
                      </svg>
                    </button>
                    <Link
                      to={`/trade/${tradeSymbol(market.sym)}`}
                      className="flex h-7 items-center rounded-md border border-brand-border px-2 text-[11px] font-semibold text-brand-text transition-colors duration-200 hover:border-brand-accent/40 hover:text-brand-accent"
                    >
                      {t("Trade")}
                    </Link>
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
    </>
  );
}




export function MarketsPage() {
  const { t, language } = useI18n();
  const locale = localeTags[language];
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const query = searchParams.get("q") || "";
  const needle = normalizeMarketQuery(query);
  const {hash} = useLocation();
  const searchRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (hash === "#"+MARKET_SEARCH_ID) {
      searchRef.current?.focus({preventScroll:true});
      searchRef.current?.select();
    }
  }, [hash]);

  const [markets, setMarkets] = useState<MarketTicker[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [refreshKey,setRefreshKey] = useState(0);
  const [filter, setFilter] = useState<MarketFilter>("all");
  const [sort, setSort] = useState<SortKey>("volume");
  const [favorites, setFavorites] = useState<string[]>(() => {
    try {
      const stored: unknown = JSON.parse(window.localStorage.getItem(FAVORITES_KEY) || "[]");
      return Array.isArray(stored)
        ? stored.filter((value): value is string => typeof value === "string").slice(0, 200)
        : [];
    } catch {
      return [];
    }
  });

  useEffect(() => startPublicMarketPolling(
    (rows) => {
      setMarkets(rows);
      setError("");
      setLoading(false);
    },
    (error) => {
      // Retain the snapshot in memory, but the existing error state hides its prices.
      setError(error instanceof Error && error.name !== "AbortError"
        ? error.message
        : "Market data is temporarily unavailable. Please try again shortly.");
      setLoading(false);
    },
  ), [refreshKey]);

  const toggleFavorite = (sym: string) => {
    setFavorites((current) => {
      const next = current.includes(sym) ? current.filter((value) => value !== sym) : [...current, sym];
      try { window.localStorage.setItem(FAVORITES_KEY, JSON.stringify(next)); } catch { /* storage may be blocked */ }
      return next;
    });
  };

  const filters: Array<[MarketFilter, string]> = [
    ["all", "All"],
    ["hot", "Hot"],
    ["gainers", "Gainers"],
    ["losers", "Losers"],
    ["favorites", "Favorites"],
  ];

  const visibleMarkets = useMemo(() => {
    const rows = markets.filter((market) => {
      if (needle && ![tradeSymbol(market.sym), getAssetName(market.sym), assetNameLabel(market.sym,t)]
        .some(value => normalizeMarketQuery(value).includes(needle))) return false;
      if (filter === "favorites") return favorites.includes(market.sym);
      if (filter === "gainers") return market.chg > 0;
      if (filter === "losers") return market.chg < 0;
      return true;
    });
    return [...rows].sort((a, b) => {
      if (sort === "change") return b.chg - a.chg;
      if (sort === "price") return b.price - a.price;
      return positiveQuoteTurnover(b.vol) - positiveQuoteTurnover(a.vol);
    });
  }, [markets, needle, filter, favorites, sort, t]);


  return (
    <div data-testid="public-market-page" className="tone-market market-reading-surface relative mx-auto flex w-full min-w-0 flex-col gap-3 p-4 sm:p-5">
      <header className="flex min-w-0 items-center justify-between gap-3 pb-1">
        <h1 className="min-w-0 truncate text-xl font-semibold leading-tight text-brand-text sm:text-2xl">{t("Markets")}</h1>
        <div className="flex shrink-0 items-center gap-2.5">
          <span role="status" className="flex items-center gap-1.5 text-[11px] font-medium text-brand-text-secondary">
            {!loading?<span aria-hidden="true" className={"size-1.5 rounded-full "+(error?"bg-brand-danger":"bg-brand-accent")}/>:null}
            {error ? t("Market unavailable") : loading ? t("Connecting") : t("Live market")}
          </span>
          {error?<button type="button" className="min-h-11 rounded-lg border border-brand-border px-2.5 text-xs font-semibold text-brand-text hover:bg-brand-surface-2 focus-visible:outline-brand-accent" onClick={()=>{
            setError("");setMarkets([]);setLoading(true);setRefreshKey(value=>value+1);
          }}>{t("Retry")}</button>:null}
        </div>
      </header>

      {/* Toolbar: search + filter chips + sort. Single hairline row, no card chrome. */}
      <div className="flex flex-col gap-2">
        <div role="search" aria-label={t("Markets")} className="relative w-full max-w-[26rem]">
          <Search aria-hidden="true" className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-brand-text-muted" />
          <input
            ref={searchRef}
            id={MARKET_SEARCH_ID}
            type="search"
            value={query}
            maxLength={80}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => {
              const value = event.target.value;
              const next = new URLSearchParams(searchParams);
              if (value) next.set("q",value);
              else next.delete("q");
              setSearchParams(next, { replace: true });
            }}
            aria-label={t("Search symbol")}
            placeholder={t("Search symbol")}
            className="h-11 w-full min-w-0 rounded-xl border border-white/[0.08] bg-brand-surface-2 pl-9 pr-3 text-base text-brand-text md:text-sm placeholder:text-brand-text-muted transition-colors duration-200 focus:border-brand-accent/50 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-accent/30"
          />
        </div>
        <div className="flex min-w-0 items-center gap-1.5 sm:gap-3">
          <div className="flex min-w-0 flex-1 gap-0.5 overflow-x-auto overscroll-x-contain sm:gap-1" role="group" aria-label={t("Spot markets")}>
            {filters.map(([key, label]) => (
              <button
                key={key}
                type="button"
                aria-pressed={filter === key}
                onClick={() => { setFilter(key); if (key === "hot") setSort("volume"); if (key === "gainers" || key === "losers") setSort("change"); }}
                className="market-filter min-h-11 shrink-0 whitespace-nowrap px-2 text-xs font-medium sm:px-3"
              >
                {t(label)}
              </button>
            ))}
          </div>
          <div className="relative grid size-11 shrink-0 place-items-center rounded-lg border border-brand-border/80 bg-brand-surface-2 text-brand-text-secondary focus-within:ring-2 focus-within:ring-brand-accent/60 md:block md:w-[166px] md:border-0 md:bg-transparent">
            <SlidersHorizontal aria-hidden="true" className="pointer-events-none size-4 md:hidden"/>
            <select
              value={sort}
            onChange={(event) => setSort(event.target.value as SortKey)}
            aria-label={t("Sort by")}
            className="absolute inset-0 h-full w-full cursor-pointer opacity-0 md:static md:rounded-lg md:border md:border-brand-border md:bg-brand-surface-2 md:px-2.5 md:text-xs md:text-brand-text md:opacity-100"
          >
            <option value="volume">{t("24h turnover (USDT)")}</option>
            <option value="change">{t("24h change")}</option>
            <option value="price">{t("Last price")}</option>
            </select>
          </div>
        </div>
      </div>

      <MarketTable
        markets={visibleMarkets}
        locale={locale}
        loading={loading}
        error={error}
        emptyMessage={needle || (filter !== "all" && markets.length) ? "No matching markets." : "No market pairs are currently available."}
        favorites={favorites}
        onToggleFavorite={toggleFavorite}
        onOpenChart={(sym) => navigate(`/chart/${tradeSymbol(sym)}`)}
        sort={sort}
        onSort={setSort}
      />
    </div>
  );
}

