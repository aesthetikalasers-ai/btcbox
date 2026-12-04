import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { ArrowDownToLine, ArrowUpFromLine, ArrowUpRight, ArrowLeftRight, Eye, EyeOff, LockKeyhole, Sprout, Wallet } from "lucide-react";
import { Button } from "../../components/ui/button";
import { Card, CardContent } from "../../components/ui/card";
import { ApiError, getAccount, type AccountBalance, type AccountSnapshot } from "../../lib/api";
import { formatDecimalAmount, localeTags, useI18n } from "../../lib/i18n";
import { TokenIcon } from "../../components/ui/TokenIcon";
import { useAuth } from "../../lib/auth";
import { DEV_OPEN_ACCOUNT_PAGES } from "../../lib/devAccess";

const PINNED_COINS = ["BTC", "ETH", "USDT"];
const BALANCE_PRIVACY_KEY = "btcbox-asset-balances-hidden";
const BALANCE_MASK = "****";

/** Display names shown under each asset symbol (Binance-style asset list). */
const COIN_NAMES: Record<string, string> = {
  BTC: "Bitcoin",
  ETH: "Ethereum",
  USDT: "TetherUS",
  USDC: "USD Coin",
  SOL: "Solana",
  BNB: "BNB",
  XRP: "XRP",
  DOGE: "Dogecoin",
  ADA: "Cardano",
  AVAX: "Avalanche",
  SUI: "Sui",
  LINK: "Chainlink",
  DOT: "Polkadot",
  LTC: "Litecoin",
  TRX: "TRON",
  BCH: "Bitcoin Cash",
  ATOM: "Cosmos",
  ETC: "Ethereum Classic",
  PEPE: "Pepe",
};

/**
 * Displays the user's asset balances and wallet actions.
 * Refreshes account data through the existing account API without changing balances.
 */
export function AssetsPage() {
  const { t, language } = useI18n();
  const { status } = useAuth();
  const authenticated = status === "authenticated";
  const numberLocale = localeTags[language];
  const [account, setAccount] = useState<AccountSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [signedOut, setSignedOut] = useState(false);
  // Keep the privacy choice on refresh and navigation within this tab.
  const [balanceHidden, setBalanceHidden] = useState(() => {
    try { return window.sessionStorage.getItem(BALANCE_PRIVACY_KEY) === "1"; }
    catch { return false; }
  });
  const requestIdRef = useRef(0);
  const controllerRef = useRef<AbortController | null>(null);

  function toggleBalanceVisibility() {
    const next = !balanceHidden;
    setBalanceHidden(next);
    try {
      if (next) window.sessionStorage.setItem(BALANCE_PRIVACY_KEY, "1");
      else window.sessionStorage.removeItem(BALANCE_PRIVACY_KEY);
    } catch { /* The toggle still works when session storage is unavailable. */ }
  }

  async function load() {
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    const requestId = ++requestIdRef.current;
    setLoading(true);
    setAccount(null);
    setError("");
    setSignedOut(false);
    try {
      const snapshot = await getAccount(controller.signal);
      if (!controller.signal.aborted && requestId === requestIdRef.current) setAccount(snapshot);
    } catch (reason) {
      if (reason instanceof Error && reason.name === "AbortError") return;
      if (controller.signal.aborted || requestId !== requestIdRef.current) return;
      setAccount(null);
      if (reason instanceof ApiError && reason.code === "AUTH_REQUIRED") {
        setSignedOut(true);
        setError("Sign in to view your assets.");
      } else {
        setError(reason instanceof Error ? reason.message : "Account data is temporarily unavailable.");
      }
    } finally {
      if (requestId === requestIdRef.current) {
        setLoading(false);
        controllerRef.current = null;
      }
    }
  }

  useEffect(() => {
    void load();
    const refreshWhenVisible = () => {
      if (document.visibilityState === "visible") void load();
    };
    window.addEventListener("focus", refreshWhenVisible);
    document.addEventListener("visibilitychange", refreshWhenVisible);
    return () => {
      requestIdRef.current += 1;
      controllerRef.current?.abort();
      window.removeEventListener("focus", refreshWhenVisible);
      document.removeEventListener("visibilitychange", refreshWhenVisible);
    };
  }, []);

  const balances = useMemo(() => {
    const entries = Object.entries(account?.balances ?? {}) as Array<[string, AccountBalance]>;
    const pinned = PINNED_COINS.map((coin) => entries.find(([c]) => c.toUpperCase() === coin)).filter((x): x is [string, AccountBalance] => Boolean(x));
    const rest = entries
      .filter(([coin]) => !PINNED_COINS.includes(coin.toUpperCase()))
      .sort((a, b) => Number(b[1].free || 0) + Number(b[1].frozen || 0) - (Number(a[1].free || 0) + Number(a[1].frozen || 0)));
    return [...pinned, ...rest];
  }, [account]);

  return (
    <div aria-busy={loading} className="tone-assets relative mx-auto flex w-full max-w-[1200px] min-w-0 flex-col gap-5 p-3 sm:p-4 md:p-6 lg:p-8">
      <div className="relative flex flex-wrap items-center justify-between gap-3">
        <h1 className="type-page-title text-brand-text">{t("Assets")}</h1>
      </div>
      {/* Signed-out visitors get a sign-in card in production builds. In local
          development the layout is rendered directly so the page can be worked
          on without a session (every account API still answers AUTH_REQUIRED). */}
      {!authenticated && !DEV_OPEN_ACCOUNT_PAGES ? (
        <Card className="border-brand-border bg-brand-surface">
          <CardContent className="flex flex-col items-center justify-center px-6 py-16 text-center">
            <span className="mb-5 flex h-16 w-16 items-center justify-center rounded-2xl border border-brand-accent/20 bg-brand-accent/10 text-brand-accent">
              <LockKeyhole className="h-8 w-8" />
            </span>
            <h2 className="text-xl font-semibold text-brand-text">{t("Sign in to view your assets.")}</h2>
            <p className="mt-2 max-w-md text-sm leading-6 text-brand-text-muted">{t("Create an account or sign in to manage your personal assets and account services.")}</p>
            <div className="mt-6 flex flex-wrap items-center justify-center gap-3">
              <Button asChild className="min-h-12 px-6 text-sm font-bold"><Link to="/login">{t("Sign in")}</Link></Button>
              <Button asChild variant="secondary" className="min-h-12 px-6 text-sm font-bold"><Link to="/register">{t("Create account")}</Link></Button>
            </div>
          </CardContent>
        </Card>
      ) : (
        <>
      {/* The auth error is a rendering artifact in dev-open mode: the wall is
          gone, so surfacing "Sign in to view your assets." as a red alert would
          be misleading. Real service errors still show. */}
      {error && (authenticated || !DEV_OPEN_ACCOUNT_PAGES) && <Card className="border-brand-danger/25 bg-brand-danger/[0.045]"><CardContent className="flex flex-wrap items-center justify-between gap-3 p-4"><p className="type-body-compact text-brand-danger" role="alert">{t(error)}</p>{signedOut && <Button asChild size="sm"><Link to="/login">{t("Sign in")}</Link></Button>}</CardContent></Card>}
      <section aria-labelledby="asset-estimated-total" className="account-overview asset-overview grid min-w-0 gap-4 px-2 py-4 sm:gap-5 sm:px-4 sm:py-6 lg:grid-cols-[minmax(0,1fr)_minmax(24rem,32rem)] lg:items-end">
        <div className="min-w-0">
          <div className="flex items-center gap-1">
            <p id="asset-estimated-total" className="text-sm font-medium text-brand-text-secondary">{t("Estimated total value")}</p>
            <Button type="button" variant="ghost" size="icon" className="account-action" onClick={toggleBalanceVisibility} aria-label={t("Toggle balance visibility")} aria-pressed={balanceHidden}>
              {balanceHidden ? <EyeOff aria-hidden="true" className="size-[18px]" /> : <Eye aria-hidden="true" className="size-[18px]" />}
            </Button>
          </div>
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-2.5 gap-y-1">
            <p className="min-w-0 font-sans text-[34px] font-semibold leading-none tracking-tight tabular-nums text-brand-text [overflow-wrap:anywhere] sm:text-[44px]">
              {loading ? "—" : balanceHidden ? BALANCE_MASK : account?.valuation_complete ? formatDecimalAmount(account.totalUsdt, numberLocale) : "—"}
            </p>
            <span className="text-sm font-semibold text-brand-text-secondary">USDT</span>
          </div>
        </div>
        <div data-testid="asset-primary-actions" className="grid w-full min-w-0 grid-cols-2 gap-2 min-[400px]:grid-cols-4">
          {([
            { to: "/deposit", label: "Deposit", icon: ArrowDownToLine, variant: "default", tone: "deposit" },
            { to: "/withdraw", label: "Withdraw", icon: ArrowUpFromLine, variant: "outline", tone: "withdraw" },
            { to: "/convert", label: "Convert", icon: ArrowLeftRight, variant: "ghost", tone: "convert" },
            { to: "/earn", label: "Earn", icon: Sprout, variant: "ghost", tone: "earn" },
          ] as const).map(({ to, label, icon: Icon, variant, tone }) => (
            <Button key={to} asChild variant={variant} className="account-action min-w-0 gap-1.5 px-1.5 text-[13px] [overflow-wrap:anywhere] min-[400px]:max-sm:flex-col min-[400px]:max-sm:gap-1 sm:px-2.5">
              <Link to={to}><span className="asset-action-icon" data-tone={tone} aria-hidden="true"><Icon className="size-4" strokeWidth={1.75}/></span><span data-asset-action-label className="min-w-0">{t(label)}</span></Link>
            </Button>
          ))}
        </div>
      </section>
      <h2 className="type-section-title text-brand-text">{t("Asset balances")}</h2>
      {loading ? <div className="space-y-2" role="status" aria-live="polite"><div className="h-14 animate-pulse rounded-xl bg-brand-surface-2"/><div className="h-14 animate-pulse rounded-xl bg-brand-surface-2"/><div className="h-14 animate-pulse rounded-xl bg-brand-surface-2"/></div>
      : balances.length ? <div data-testid="asset-balance-list" className="overflow-hidden pb-[calc(120px+env(safe-area-inset-bottom))] md:pb-4">
        <div className="divide-y divide-brand-border/65 border-b border-brand-border/65">
          {balances.map(([coin, balance]) => {
            const coinName = COIN_NAMES[coin];
            return (
              <div key={coin} className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] gap-x-3 px-1 py-3.5 transition-colors hover:bg-white/[0.025] sm:items-center sm:gap-x-5">
                <div className="col-span-2 flex min-w-0 items-start gap-2.5 sm:col-span-1 sm:w-full sm:max-w-[43rem] sm:items-center sm:gap-3">
                  <TokenIcon symbol={coin} className="h-9 w-9 shrink-0" />
                  <div className="min-w-0 flex-1">
                    <p className="font-semibold text-brand-text">{coin}</p>
                    <p className="mt-0.5 truncate text-[11px] text-brand-text-muted">{coinName ? t(coinName) : coin}</p>
                  </div>
                  <div className="min-w-0 max-w-[60%] text-right [overflow-wrap:anywhere]">
                    <p className="font-mono text-sm font-bold tabular-nums text-brand-text">{balanceHidden ? BALANCE_MASK : formatDecimalAmount(balance.free, numberLocale)}</p>
                    <p className="mt-0.5 text-[11px] tabular-nums text-brand-text-muted">{t("In orders")}: {balanceHidden ? BALANCE_MASK : formatDecimalAmount(balance.frozen, numberLocale)}</p>
                    {balance.valuation_available === true && balance.usdt !== undefined ? <p className="mt-0.5 text-[11px] tabular-nums text-brand-text-muted">{balanceHidden ? BALANCE_MASK : formatDecimalAmount(balance.usdt, numberLocale)} USDT</p> : null}
                  </div>
                </div>
                <div className="col-start-2 flex justify-end sm:col-auto">
                  {/* Earn is a first-level entry in the card above and in the global
                      navigation. Repeating it on every asset row split the same
                      action across three places, so each row keeps only Trade. */}
                  {coin!=="USDT"?<Link to={`/trade/${coin}USDT`} className="account-action inline-flex min-h-11 items-center gap-1.5 px-2.5 text-xs font-semibold text-brand-text-secondary transition-colors hover:bg-white/[0.045] hover:text-brand-text focus-visible:outline-2 focus-visible:outline-brand-accent">
                    {t("Trade")} <ArrowUpRight aria-hidden="true" className="size-3.5"/>
                  </Link>:null}
                </div>
              </div>
            );
          })}
        </div>
      </div>
      : (authenticated && (signedOut || error)) ? <Card className="border-brand-border bg-brand-surface"><CardContent className="flex flex-col items-center px-5 py-12 text-center"><Wallet className="mb-3 h-9 w-9 page-accent"/><p className="type-card-title text-brand-text">{t(signedOut ? "Sign in required" : "Assets could not be loaded")}</p><p className="type-body-compact mt-2 max-w-md text-brand-text-muted">{t(signedOut ? "Your private balances are available after you sign in." : "Refresh after the account service is available. No balance values have been fabricated.")}</p></CardContent></Card>
      : <div className="empty-state"><span className="empty-state-icon"><Wallet aria-hidden="true" className="size-5"/></span><p className="empty-state-hint">{t("No asset balances are currently available.")}</p></div>}
        </>
      )}
    </div>
  );
}
