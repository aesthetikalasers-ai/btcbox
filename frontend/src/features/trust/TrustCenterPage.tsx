import { Link, useLocation } from "react-router-dom";
import { ChevronRight, CircleDollarSign, FileText, ShieldAlert, ShieldCheck, Wallet } from "lucide-react";
import { supportReturnPath } from "../../lib/supportNavigation";
import { useI18n } from "../../lib/i18n";
import { TrustPage } from "./TrustLayout";

const ENTRIES = [
  { to: "/security", icon: ShieldCheck, title: "Security" },
  { to: "/transparency", icon: Wallet, title: "Transparency" },
  { to: "/fees", icon: CircleDollarSign, title: "Fees and limits" },
  { to: "/rules", icon: FileText, title: "Trading rules" },
  { to: "/risk", icon: ShieldAlert, title: "Risk disclosure" },
];

/**
 * Trust centre — the single entry point for everything a cautious user wants to
 * verify before depositing. Keeping these links in one place (rather than
 * scattering them in a footer only) is the point of this page.
 */
export function TrustCenterPage() {
  const { t } = useI18n();
  const { state } = useLocation();
  const routeState = state as {from?:string;supportFrom?:unknown}|null;
  const from = routeState?.from;
  const backTo = from === "/support/help" || from === "/support" ? from : "/me";
  const backState = backTo === "/me" ? undefined : {from:supportReturnPath({from:routeState?.supportFrom})};
  return (
    <TrustPage
      title="Trust centre"
      backTo={backTo}
      backState={backState}
    >
      <div className="divide-y divide-brand-border/60">
        {ENTRIES.map((entry) => (
          <Link key={entry.to} to={entry.to} className="flex min-h-12 min-w-0 items-center gap-3 px-1 py-2 text-sm transition-colors hover:bg-brand-surface-hover focus-visible:outline-brand-accent">
            <entry.icon aria-hidden="true" className="h-4 w-4 shrink-0 text-brand-text-muted" />
            <span className="min-w-0 flex-1 font-medium text-brand-text">{t(entry.title)}</span>
            <ChevronRight aria-hidden="true" className="h-4 w-4 shrink-0 text-brand-text-muted" />
          </Link>
        ))}
      </div>
    </TrustPage>
  );
}
