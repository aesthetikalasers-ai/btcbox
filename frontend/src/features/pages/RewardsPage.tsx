import { useEffect, useRef, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { Check, Copy, Gift, Headset, Inbox } from "lucide-react";
import { AuthRestoreState } from "../../components/AuthRestoreState";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { useAuth } from "../../lib/auth";
import { DEV_OPEN_ACCOUNT_PAGES } from "../../lib/devAccess";
import { useAuthDialog } from "../../lib/auth-dialog";
import { useI18n } from "../../lib/i18n";
import { getReferralData, referralShareUrl, type ReferralData } from "../../lib/referral";
import { PageFrame } from "./PageFrame";

/**
 * Referral rewards.
 *
 * Rendering rules, in order of precedence:
 *   1. Signed out            -> sign-in prompt (opens the shared auth dialog).
 *   2. Programme not enabled -> a plain "not open yet" notice with no figures.
 *   3. Enabled               -> only the values the backend actually returned.
 *
 * Nothing here exposes internal implementation detail to the visitor: no
 * endpoint names, no field names, no placeholder percentages and no invented
 * earnings. Missing values render as an em dash rather than a guess.
 */
export function RewardsPage() {
  const { t, language } = useI18n();
  const location = useLocation();
  const requestedBack = (location.state as { from?: string } | null)?.from;
  const backTo = requestedBack === "/home" || requestedBack === "/me" ? requestedBack : "/me";
  const { status } = useAuth();
  const { openAuthDialog } = useAuthDialog();
  const [data, setData] = useState<ReferralData | null>(null);
  const [loading, setLoading] = useState(status === "authenticated");
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const [copied, setCopied] = useState<"code" | "link" | "">("");
  const copyTimeout=useRef<number | null>(null);
  useEffect(() => () => { if (copyTimeout.current !== null) window.clearTimeout(copyTimeout.current); }, []);

  useEffect(() => {
    if (status !== "authenticated") {
      setData(null);
      setLoading(false);
      setError("");
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    setError("");
    getReferralData(controller.signal)
      .then((result) => { if (!controller.signal.aborted) setData(result); })
      .catch(() => {
        if (controller.signal.aborted) return;
        setData(null);
        setError("Reward information is temporarily unavailable.");
      })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [status, reload]);

  const copy = async (value: string | undefined, key: "code" | "link") => {
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      setCopied(key);
      if (copyTimeout.current !== null) window.clearTimeout(copyTimeout.current);
      copyTimeout.current = window.setTimeout(() => setCopied(""), 1800);
    } catch { /* clipboard unavailable: the value stays selectable */ }
  };

  const formatTime = (raw: string) => {
    const parsed = new Date(raw);
    return Number.isNaN(parsed.getTime()) ? raw : parsed.toLocaleString(language);
  };
  const overview = data?.overview;
  const records = data?.records ?? [];
  const shareUrl = overview ? referralShareUrl(overview) : undefined;

  const shell = { title: "Rewards & referrals", tone: "account", backTo, className: "rewards-overview-page" } as const;
  const gift = <span aria-hidden="true" className="reward-gift"><Gift className="size-7" strokeWidth={1.7}/></span>;

  if (status === "loading" || loading) {
    return <PageFrame {...shell}><AuthRestoreState label="Loading reward information…" /></PageFrame>;
  }

  if (status !== "authenticated" && !DEV_OPEN_ACCOUNT_PAGES) {
    return <PageFrame {...shell}>
      <section className="account-overview flex flex-wrap items-center justify-between gap-4 py-5 sm:py-7">
        <div className="flex min-w-0 items-center gap-3">
          {gift}<h2 className="type-section-title">{t("Sign in to view your rewards")}</h2>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button className="account-action" onClick={() => openAuthDialog("login")}>{t("Sign in")}</Button>
          <Button variant="outline" className="account-action" onClick={() => openAuthDialog("register")}>{t("Create account")}</Button>
        </div>
      </section>
    </PageFrame>;
  }

  if (error) {
    return <PageFrame {...shell}>
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-brand-border py-4">
        <p className="text-sm text-brand-danger" role="alert">{t(error)}</p>
        <Button variant="outline" className="account-action" onClick={() => setReload(n => n + 1)}>{t("Try again")}</Button>
      </div>
    </PageFrame>;
  }

  if (!overview?.available) {
    return <PageFrame {...shell}>
      <section aria-labelledby="rewards-unavailable" className="flex flex-col items-start gap-3 border-b border-brand-border/65 py-5 sm:flex-row sm:items-center sm:gap-4 sm:py-7">
        {gift}
        <h2 id="rewards-unavailable" className="min-w-0 flex-1 text-base font-semibold text-brand-text sm:text-lg">{t("Referral rewards are not open yet")}</h2>
        <Button asChild variant="ghost" className="account-action gap-2 px-2.5">
          <Link to="/support"><Headset aria-hidden="true" className="size-4 text-brand-violet"/>{t("Contact support")}</Link>
        </Button>
      </section>
    </PageFrame>;
  }

  const inviteDetails = [
    { key:"code", label:"Your invite code", value:overview.code, mono:true },
    { key:"link", label:"Invite link", value:shareUrl, mono:false },
  ] as const;
  const summary = [
    { label:"Total rewards", value:overview.totalEarned, asset:overview.asset },
    { label:"Pending", value:overview.pendingEarned, asset:overview.asset },
    { label:"Direct invites", value:overview.directCount },
    { label:"Second-level invites", value:overview.indirectCount },
  ] as const;

  return <PageFrame {...shell}>
    <section aria-labelledby="rewards-invite" className="account-overview py-4 sm:py-5">
      <div className="flex items-center gap-3">{gift}<h2 id="rewards-invite" className="type-section-title">{t("Invite")}</h2></div>
      <div className="mt-3 grid min-w-0 gap-y-2 sm:grid-cols-2 sm:gap-x-6">
        {inviteDetails.map(({key,label,value,mono}) => (
          <div key={key} className="flex min-w-0 items-center justify-between gap-2 py-1.5">
            <div className="min-w-0">
              <p id={"reward-copy-"+key} className="text-xs font-medium text-brand-text-muted">{t(label)}</p>
              <p className={"mt-1 select-text text-sm text-brand-text [overflow-wrap:anywhere] "+(mono?"font-mono font-semibold":"")}>{value ?? "—"}</p>
            </div>
            <Button type="button" size="icon" variant="ghost" className="account-action" disabled={!value} onClick={() => void copy(value,key)} aria-label={t("Copy")} aria-describedby={"reward-copy-"+key} title={t("Copy")}>
              {copied === key ? <Check aria-hidden="true" className="size-4 text-brand-success"/> : <Copy aria-hidden="true" className="size-4"/>}
            </Button>
          </div>
        ))}
      </div>
      <span role="status" className="sr-only">{copied ? t("Copied") : ""}</span>
    </section>

    <dl aria-label={t("Reward summary")} className="grid min-w-0 grid-cols-2 gap-x-4 gap-y-4 border-b border-brand-border/65 py-2 pb-5 lg:grid-cols-4">
      {summary.map((item,index) => (
        <div key={item.label} className="min-w-0">
          <dt className="text-xs font-medium text-brand-text-muted [overflow-wrap:anywhere]">{t(item.label)}</dt>
          <dd className={"mt-1 text-lg font-semibold tabular-nums [overflow-wrap:anywhere] "+(index===0&&item.value!==undefined?"text-brand-orange":"text-brand-text")}>
            {item.value ?? "—"} {item.value!==undefined&&"asset" in item&&item.asset?<span className="text-xs font-medium text-brand-text-secondary">{item.asset}</span>:null}
          </dd>
        </div>
      ))}
    </dl>

    <section aria-labelledby="reward-records" className="space-y-2">
      <h2 id="reward-records" className="type-section-title">{t("Reward records")}</h2>
      {records.length === 0 ? <div className="empty-state"><Inbox aria-hidden="true" className="size-5 text-brand-text-muted"/><p className="empty-state-hint">{t("No reward records yet.")}</p></div>
      : <ul className="divide-y divide-brand-border/65">
        {records.map(row => <li key={row.id} className="flex min-w-0 flex-wrap items-center justify-between gap-2 py-3">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <Badge variant="outline">{t("Level")} {row.level}</Badge>
            <span className="min-w-0 text-sm text-brand-text-muted [overflow-wrap:anywhere]">{formatTime(row.time)}</span>
          </div>
          <div className="flex min-w-0 flex-wrap items-center gap-2.5">
            <Badge variant="outline" className={row.status === "settled" ? "border-brand-success/30 text-brand-success" : "border-brand-border text-brand-text-muted"}>{t(row.status === "settled" ? "Settled" : "Pending")}</Badge>
            <span className="min-w-0 font-mono text-sm font-semibold tabular-nums text-brand-text [overflow-wrap:anywhere]">{row.amount} {row.asset}</span>
          </div>
        </li>)}
      </ul>}
    </section>
  </PageFrame>;
}
