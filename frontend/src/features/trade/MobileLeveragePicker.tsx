import * as Dialog from "@radix-ui/react-dialog";
import { ChevronDown, X } from "lucide-react";
import { useEffect, useState } from "react";
import { useI18n } from "../../lib/i18n";
import { cn } from "../../lib/utils";

export function MobileLeveragePicker({ value, max, disabled, onChange }: {
  value: number;
  max: number;
  disabled: boolean;
  onChange: (leverage: number) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(value);
  const pending = Math.min(max, draft);
  const canChoose = !disabled && max > 1;
  useEffect(() => {
    if (!open) return;
    const desktop = window.matchMedia("(min-width: 80rem)");
    const closeOnDesktop = () => { if (desktop.matches) setOpen(false); };
    closeOnDesktop();
    desktop.addEventListener("change", closeOnDesktop);
    return () => desktop.removeEventListener("change", closeOnDesktop);
  }, [open]);
  const stops = [...new Set([1, 10, 20, 50, max].filter((n) => n <= max))];

  return (
    <Dialog.Root open={open} onOpenChange={(next) => {
      if (next) setDraft(value);
      setOpen(next && canChoose);
    }}>
      <Dialog.Trigger asChild>
        <button type="button" data-testid="perp-mobile-leverage" disabled={!canChoose}
          aria-label={`${t("Leverage")}: ${value}×`}
          className="relative flex h-10 min-w-0 items-center justify-center rounded-md bg-brand-surface-2 px-4 text-[13px] font-medium tabular-nums text-brand-text transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-brand-accent enabled:hover:bg-brand-surface-hover disabled:text-brand-text-muted">
          {value}×
          {canChoose ? <ChevronDown className="absolute right-1.5 size-3 text-brand-text-muted" aria-hidden="true" /> : null}
        </button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[70] bg-black/65" />
        <Dialog.Content aria-describedby={undefined}
          className="fixed inset-x-0 bottom-0 z-[71] mx-auto w-full max-w-md rounded-t-xl border border-brand-border bg-brand-surface px-4 pt-2 pb-[calc(env(safe-area-inset-bottom)+1rem)] shadow-overlay">
          <div className="flex h-11 items-center justify-between">
            <Dialog.Title className="text-sm font-semibold text-brand-text">{t("Leverage")}</Dialog.Title>
            <Dialog.Close asChild>
              <button type="button" aria-label={t("Close")} className="flex size-11 items-center justify-end pr-1 text-brand-text-muted focus-visible:outline-brand-accent">
                <X className="size-4" aria-hidden="true" />
              </button>
            </Dialog.Close>
          </div>
          <div className="text-center text-2xl font-semibold tabular-nums text-brand-text" data-testid="perp-leverage-draft">{pending}×</div>
          <input type="range" min="1" max={max} step="1" value={pending}
            aria-label={t("Leverage")} aria-valuetext={`${pending}×`}
            className="h-11 w-full cursor-pointer accent-brand-accent"
            onChange={(e) => setDraft(Number(e.target.value))} />
          <div className="grid gap-1.5" style={{ gridTemplateColumns: `repeat(${stops.length}, minmax(0, 1fr))` }}>
            {stops.map((n) => (
              <button key={n} type="button" aria-pressed={pending === n} onClick={() => setDraft(n)}
                className={cn("h-10 rounded-md text-xs font-medium tabular-nums focus-visible:outline-brand-accent",
                  pending === n ? "bg-brand-surface-hover text-brand-text" : "bg-brand-surface-2 text-brand-text-muted")}>
                {n}×
              </button>
            ))}
          </div>
          <Dialog.Close asChild>
            <button type="button" disabled={!canChoose}
              onClick={() => { if (canChoose) onChange(pending); }}
              className="mt-3 h-11 w-full rounded-md bg-brand-accent text-sm font-semibold text-black focus-visible:outline-brand-accent disabled:opacity-50">
              {t("Apply leverage")}
            </button>
          </Dialog.Close>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
