import { useEffect, useRef, useState } from "react";
import { ImageIcon } from "lucide-react";
import { Button } from "../../components/ui/button";
import { useI18n } from "../../lib/i18n";

/** Load one image on demand, keep it memory-only, and revoke it on conversation change. */
export function SupportImage({ load }: { load: (signal: AbortSignal) => Promise<Blob> }) {
  const { t } = useI18n();
  const [src, setSrc] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const request = useRef<AbortController | null>(null);
  const objectUrl = useRef("");
  useEffect(() => () => {
    request.current?.abort();
    if (objectUrl.current) URL.revokeObjectURL(objectUrl.current);
  }, []);

  async function show() {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setFailed(false);
    try {
      const image = await load(controller.signal);
      if (controller.signal.aborted) return;
      objectUrl.current = URL.createObjectURL(image);
      setSrc(objectUrl.current);
    } catch {
      if (!controller.signal.aborted) setFailed(true);
    } finally {
      if (!controller.signal.aborted) {
        setBusy(false);
        request.current = null;
      }
    }
  }

  return src ? <img src={src} alt={t("Photo attachment")} className="mt-1 max-h-[50dvh] max-w-full rounded-lg object-contain" />
    : <div className="mt-1">
      <Button type="button" size="sm" variant="outline" className="min-h-11 gap-2" onClick={() => void show()} disabled={busy}>
        <ImageIcon className="h-4 w-4" aria-hidden="true" />{busy ? t("Loading…") : t("Open secure image")}
      </Button>
      {failed && <p role="alert" className="mt-1 text-xs text-brand-danger">{t("Could not load the photo. Try again.")}</p>}
    </div>;
}
