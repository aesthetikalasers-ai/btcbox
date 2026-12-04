import { useEffect, useState } from "react";
import { ChevronDown, RefreshCw } from "lucide-react";
import { Button } from "../../components/ui/button";
import { getSupportFaq, type SupportFaqEntry } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { cn } from "../../lib/utils";

// Help copy is owned by the backend (`support_faq` in the persisted state document)
// so operations can add, edit, reorder, disable or delete articles from the
// administrator console without shipping a new frontend build. Nothing is
// hard-coded here: when the catalogue is empty or unreachable the component says
// so instead of showing stale bundled answers.
//
// The six identifiers below are the articles BTCBOX ships by default. Their copy
// lives in the translation dictionary, so passing them through `t()` keeps the
// help centre localised. Staff-authored articles are rendered verbatim, which is
// why they are not passed through `t()` (that would only emit missing-key noise).
const DEFAULT_FAQ_IDS = new Set([
  "faq-account-verification",
  "faq-deposit-withdrawal-time",
  "faq-products",
  "faq-account-security",
  "faq-order-failures",
  "faq-support-replies",
]);

export function SupportFaq() {
  const { t } = useI18n();
  const [entries, setEntries] = useState<SupportFaqEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState<string[]>([]);
  const [reload, setReload] = useState(0);
  const toggle = (id: string) => setOpen((current) => current.includes(id) ? current.filter((item) => item !== id) : [...current, id]);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setFailed(false);
    getSupportFaq(controller.signal)
      .then((items) => {
        if (controller.signal.aborted) return;
        setEntries(items);
      })
      .catch((reason: unknown) => {
        if (reason instanceof Error && reason.name === "AbortError") return;
        if (!controller.signal.aborted) { setEntries([]); setFailed(true); }
      })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [reload]);

  const label = (entry: SupportFaqEntry, value: string) => DEFAULT_FAQ_IDS.has(entry.id) ? t(value) : value;

  return (
    <section aria-label={t("Frequently asked questions")}>
      <div className="divide-y divide-brand-border/60 border-t border-brand-border">
        {loading ? <p className="px-1 py-3 text-sm text-brand-text-muted" role="status">{t("Loading help articles…")}</p>
        : failed ? <div className="px-1 py-3"><p className="text-sm text-brand-text-muted" role="alert">{t("Help articles could not be loaded.")}</p><Button type="button" size="sm" variant="outline" className="mt-3" onClick={() => setReload((n) => n + 1)}><RefreshCw className="mr-2 h-4 w-4" />{t("Try again")}</Button></div>
        : entries.length === 0 ? <p className="px-1 py-3 text-sm text-brand-text-muted">{t("No help articles yet.")}</p>
        : entries.map((entry, index) => {
          const expanded = open.includes(entry.id);
          const panelId = `support-faq-panel-${index}`;
          const triggerId = `support-faq-trigger-${index}`;
          return (
            <div key={entry.id}>
              <h3 className="m-0">
                <button
                  id={triggerId}
                  type="button"
                  aria-expanded={expanded}
                  aria-controls={panelId}
                  onClick={() => toggle(entry.id)}
                  className="flex min-h-12 w-full min-w-0 items-center gap-3 px-1 py-2 text-left transition-colors hover:bg-brand-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-brand-accent/70"
                >
                  <span className="min-w-0 flex-1 text-sm font-semibold text-brand-text">{label(entry, entry.question)}</span>
                  <ChevronDown aria-hidden="true" className={cn("h-4 w-4 shrink-0 text-brand-text-muted transition-transform", expanded && "rotate-180")} />
                </button>
              </h3>
              {expanded && (
                <div id={panelId} role="region" aria-labelledby={triggerId} className="px-1 pb-3">
                  <p className="whitespace-pre-wrap break-words text-sm leading-6 text-brand-text-secondary">{label(entry, entry.answer)}</p>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}
