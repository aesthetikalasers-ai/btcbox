import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Paperclip, Send, X } from "lucide-react";
import { Button } from "../../components/ui/button";
import { Card } from "../../components/ui/card";
import { ApiError, getSupportAttachment, getSupportThread, sendSupportMessage, type SupportMessage, type SupportUpload } from "../../lib/api";
import { useAuth } from "../../lib/auth";
import { localeTags, useI18n } from "../../lib/i18n";
import { SupportImage } from "./SupportImage";
import { prepareSupportImage, SUPPORT_PHOTO_TYPES } from "./prepareSupportImage";

type Pending = { requestId: string; content: string; image?: SupportUpload };
function readPending(accountKey: string, legacyKey: string): Pending | null {
  try {
    const saved = window.sessionStorage.getItem(accountKey);
    const legacy = !saved && legacyKey ? window.sessionStorage.getItem(legacyKey) : null;
    if (!saved && !legacy) return null;
    const entry = JSON.parse(saved || legacy || "") as { request_id?: unknown; content?: unknown };
    if (typeof entry.request_id !== "string" || !/^[A-Za-z0-9_-]{16,100}$/.test(entry.request_id) ||
      typeof entry.content !== "string" || !entry.content.trim() || entry.content.length > 2000) return null;
    if (legacy && legacyKey) {
      try {
        window.sessionStorage.setItem(accountKey, legacy);
        window.sessionStorage.removeItem(legacyKey);
      } catch { /* Restore in memory even when moving the prior pending item fails. */ }
    }
    return { requestId: entry.request_id, content: entry.content };
  } catch { return null; }
}

export function SupportChat({ standalone = false }: { standalone?: boolean }) {
  const { status, email, accountUid } = useAuth();
  if (status !== "authenticated" || !accountUid) return null;
  return <Conversation key={accountUid} uid={accountUid} email={email} standalone={standalone} />;
}

function Conversation({ uid, email, standalone }: { uid: string; email: string; standalone: boolean }) {
  const { t, language } = useI18n();
  const accountKey = "btcbox.support.pending.v2." + uid;
  const legacyKey = email.trim() ? "btcbox.support.pending.v1." + email.trim().toLowerCase() : "";
  const [messages, setMessages] = useState<SupportMessage[]>([]);
  const [initialLoading, setInitialLoading] = useState(true);
  const [readError, setReadError] = useState("");
  const [reload, setReload] = useState(0);
  const [draft, setDraft] = useState("");
  const [image, setImage] = useState<SupportUpload>();
  const [preparing, setPreparing] = useState(false);
  const [photoLimit, setPhotoLimit] = useState(0);
  const [sending, setSending] = useState(false);
  const [pending, setPending] = useState<Pending | null>(() => readPending(accountKey, legacyKey));
  const [sendError, setSendError] = useState("");
  const list = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const alive = useRef(true);
  const sendingLock = useRef(false);
  const photoLock = useRef(false);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, [uid]);

  const read = useCallback(async (signal: AbortSignal, foreground: boolean) => {
    try {
      const thread = await getSupportThread(signal);
      if (signal.aborted) return;
      setMessages(thread.messages);
      setReadError("");
      setPhotoLimit(thread.attachmentMaxBytes);
    } catch (reason) {
      if (signal.aborted) return;
      if (foreground) setReadError(reason instanceof Error ? reason.message : "Unable to reach BTCBOX support. Please try again.");
    } finally {
      if (foreground && !signal.aborted) setInitialLoading(false);
    }
  }, []);

  useEffect(() => {
    const initial = new AbortController();
    let background: AbortController | undefined;
    void read(initial.signal, true);
    const timer = window.setInterval(() => {
      if (document.visibilityState !== "visible" || sendingLock.current || (background && !background.signal.aborted)) return;
      const controller = new AbortController();
      background = controller;
      void read(controller.signal, false).finally(() => { if (background === controller) background = undefined; });
    }, 30_000);
    return () => { initial.abort(); background?.abort(); window.clearInterval(timer); };
  }, [read, reload]);

  useEffect(() => {
    if (follow.current && list.current) list.current.scrollTop = list.current.scrollHeight;
  }, [messages]);

  async function choose(file: File | undefined) {
    if (!file || !photoLimit || pending || photoLock.current || sendingLock.current) return;
    photoLock.current = true;
    setPreparing(true);
    setSendError("");
    try {
      const ready = await prepareSupportImage(file, photoLimit);
      if (alive.current) setImage(ready);
    } catch {
      if (alive.current) setSendError("Choose a JPEG, PNG or WebP image under 8 MB.");
    } finally {
      photoLock.current = false;
      if (alive.current) setPreparing(false);
    }
  }

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (sendingLock.current || photoLock.current) return;
    const content = pending ? pending.content : draft.trim();
    const attachment = pending ? pending.image : image;
    if (!content && !attachment) return;
    let requestId: string;
    try { requestId = pending?.requestId || window.crypto.randomUUID(); }
    catch { setSendError("Unable to reach BTCBOX support. Please try again."); return; }
    // Keep legacy text retries restorable; do not persist customer images in browser storage.
    if (!attachment) {
      try { window.sessionStorage.setItem(accountKey, JSON.stringify({ request_id: requestId, content })); }
      catch { /* This tab can still retry the same in-memory request. */ }
    }
    sendingLock.current = true;
    setPending({ requestId, content, image: attachment });
    setSending(true);
    setSendError("");
    try {
      const result = await sendSupportMessage(content, requestId, attachment);
      try {
        window.sessionStorage.removeItem(accountKey);
        if (legacyKey) window.sessionStorage.removeItem(legacyKey);
      } catch { /* The same request identifier makes a restored send idempotent. */ }
      if (!alive.current) return;
      setDraft("");
      setImage(undefined);
      setPending(null);
      follow.current = true;
      if (!result.duplicate && !attachment && result.message_id) {
        const id = result.message_id;
        setMessages(current => current.some(item => item.id === id) ? current : [...current, {
          id, content, from: "user", time: result.time || new Date().toISOString(),
        }]);
      }
      // The server snapshot is used for attachments and for duplicate acknowledgments.
      setReload(value => value + 1);
    } catch (reason) {
      if (!alive.current) return;
      if (reason instanceof ApiError && reason.status >= 400 && reason.status < 500 && reason.status !== 409) {
        // The server definitively did not accept this request. Allow correction and a new send.
        try {
          window.sessionStorage.removeItem(accountKey);
          if (legacyKey) window.sessionStorage.removeItem(legacyKey);
        } catch { /* Keep UI correction available. */ }
        setDraft(content);
        setImage(attachment);
        setPending(null);
      }
      setSendError(reason instanceof Error ? reason.message : "Unable to reach BTCBOX support. Please try again.");
    } finally {
      sendingLock.current = false;
      if (alive.current) setSending(false);
    }
  }

  function date(raw: string) {
    const parsed = new Date(raw);
    return Number.isNaN(parsed.getTime()) ? raw : parsed.toLocaleString(localeTags[language]);
  }
  const chosen = pending ? pending.image : image;

  return (
    <Card className={standalone ? "flex min-h-0 flex-1 flex-col overflow-hidden border-brand-border bg-brand-surface" : "overflow-hidden border-brand-border bg-brand-surface"}>
      <div ref={list} role="log" aria-label={t("Your conversation")}
        onScroll={event => { const panel = event.currentTarget; follow.current = panel.scrollHeight - panel.scrollTop - panel.clientHeight < 100; }}
        className={`min-h-0 space-y-3 overflow-y-auto overscroll-contain p-3 sm:p-5 ${standalone ? "flex-1" : "max-h-72"}`}>
        {initialLoading ? <p role="status" className="px-1 text-sm text-brand-text-muted">{t("Loading…")}</p> : null}
        {readError ? <div className="flex flex-wrap items-center gap-2 px-1 text-sm"><span role="alert" className="text-brand-danger">{t(readError)}</span><Button type="button" size="sm" variant="outline" onClick={() => setReload(value => value + 1)}>{t("Try again")}</Button></div> : null}
        {!initialLoading && !readError && messages.length === 0 ? <p className="px-1 pt-2 text-sm text-brand-text-muted">{t("No messages yet. Start a conversation below.")}</p> : null}
        {messages.map(item => (
          <div key={item.id} className={`flex ${item.from === "user" ? "justify-end" : "justify-start"}`}>
            <div className={`min-w-0 max-w-[88%] rounded-xl px-3 py-2 text-sm sm:max-w-[75%] ${item.from === "user" ? "bg-brand-accent/15 text-brand-text" : "bg-brand-surface-2 text-brand-text-secondary"}`}>
              {item.attachment ? <SupportImage load={signal => getSupportAttachment(item.id, signal)} /> : null}
              {item.content ? <p className="whitespace-pre-wrap break-words">{item.content}</p> : null}
              <p className="mt-1 text-[10px] text-brand-text-muted">{date(item.time)}</p>
            </div>
          </div>
        ))}
      </div>
      <form onSubmit={send} className="shrink-0 space-y-2 border-t border-brand-border bg-brand-surface p-3 sm:px-4">
        {chosen ? <div className="flex items-center gap-2 text-sm"><img src={"data:"+chosen.mime_type+";base64,"+chosen.data_base64} alt="" className="h-14 w-14 rounded-md border border-brand-border object-cover" /><span>{t("Photo attachment")}</span>
          {!pending && <Button type="button" size="sm" variant="ghost" className="min-h-11" aria-label={t("Remove photo")} onClick={() => setImage(undefined)}><X className="h-4 w-4" aria-hidden="true" /></Button>}
        </div> : null}
        {sendError ? <p role="alert" className="break-words text-sm text-brand-danger">{t(sendError)}</p> : null}
        <div className="flex items-end gap-2">
          {photoLimit > 0 && !pending ? <label className="inline-flex min-h-11 min-w-11 shrink-0 cursor-pointer items-center justify-center rounded-lg border border-brand-border text-brand-text-muted hover:text-brand-text focus-within:ring-2 focus-within:ring-brand-accent/60 has-disabled:cursor-default has-disabled:opacity-50">
            <Paperclip className="h-5 w-5" aria-hidden="true" />
            <input type="file" aria-label={t("Attach photo")} className="sr-only" accept={SUPPORT_PHOTO_TYPES} disabled={sending || preparing} onChange={event => {
              const file = event.currentTarget.files?.[0];
              event.currentTarget.value = "";
              void choose(file);
            }} />
          </label> : null}
          <textarea value={pending?.content ?? draft} onChange={event => setDraft(event.target.value)} disabled={sending || !!pending}
            onPaste={event => {
              if (!photoLimit || pending || sending || preparing) return;
              const screenshot = Array.from(event.clipboardData.files).find(file => SUPPORT_PHOTO_TYPES.split(",").includes(file.type));
              if (screenshot) {
                event.preventDefault();
                void choose(screenshot);
              }
            }}
            maxLength={2000} rows={2} aria-label={t("Type your message (1–2,000 characters)")} placeholder={t("Type your message (1–2,000 characters)")}
            className="min-w-0 flex-1 resize-none rounded-lg border border-brand-border bg-brand-surface-2 px-3 py-2 text-sm text-brand-text outline-none placeholder:text-brand-text-muted focus:border-brand-accent/60 focus:ring-2 focus:ring-brand-accent/15" />
          <Button type="submit" aria-label={sending ? t("Sending…") : pending ? t("Retry same request") : t("Send message")}
            disabled={sending || preparing || !(pending || draft.trim() || image)} className="min-h-11 min-w-11 shrink-0 gap-2 px-2.5 sm:px-3">
            <Send className="h-4 w-4" aria-hidden="true" />
            <span className={pending ? "" : "hidden sm:inline"}>{sending ? t("Sending…") : pending ? t("Retry") : t("Send message")}</span>
          </Button>
        </div>
      </form>
    </Card>
  );
}
