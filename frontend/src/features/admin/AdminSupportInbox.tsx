import { isSupportAttachment } from "../../lib/api";
import { SupportImage } from "../support/SupportImage";
import * as Dialog from "@radix-ui/react-dialog";
import { ArrowLeft, CheckCheck, Info, RefreshCw, Search, X } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Button } from "../../components/ui/button";
import { adminText } from "../../lib/admin-i18n";
import { cn } from "../../lib/utils";
import { supportReplyRetryExpired, type PendingSupportReply } from "./support-reply-intent";

type SupportThread = {
  uid: string;
  email: string;
  messages: Array<Record<string, unknown>>;
  latestTime: string;
  unanswered: number;
  adminUnreadCount: number;
};
type Filter = "all" | "awaiting" | "unread";

function displayTime(value: unknown, kind: "date" | "clock" | "full" | "compact") {
  const date = new Date(String(value || ""));
  if (Number.isNaN(date.getTime())) return "";
  if (kind === "date") return date.toLocaleDateString("zh-CN");
  if (kind === "full") return date.toLocaleString("zh-CN");
  if (kind === "compact" && date.toDateString() !== new Date().toDateString()) {
    return date.toLocaleDateString("zh-CN", { month: "numeric", day: "numeric" });
  }
  return date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
}

function CustomerDetails({ thread, onProfile }: { thread: SupportThread; onProfile?: (uid: string) => void }) {
  return (
    <Dialog.Root>
      <Dialog.Trigger asChild>
        <Button type="button" size="sm" variant="ghost" className="min-h-10 shrink-0 gap-1.5 px-2" aria-label={adminText("Customer details")}>
          <Info aria-hidden="true" size={16} /><span className="hidden md:inline">{adminText("Customer details")}</span>
        </Button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[80] bg-black/45" />
        <Dialog.Content aria-describedby={undefined} className="tone-admin fixed inset-y-0 right-0 z-[81] w-full max-w-sm overflow-y-auto border-l border-brand-border bg-brand-surface p-4 shadow-overlay sm:p-5">
          <div className="flex items-center justify-between gap-2">
            <Dialog.Title className="text-base font-semibold text-brand-text">{adminText("Customer details")}</Dialog.Title>
            <Dialog.Close asChild>
              <Button type="button" variant="ghost" size="sm" aria-label={adminText("Close")} className="size-10 p-0 sm:px-0"><X aria-hidden="true" size={18} /></Button>
            </Dialog.Close>
          </div>
          <dl className="mt-4 divide-y divide-brand-border text-sm">
            {([["Email", thread.email], ["UID", thread.uid], ["Latest message time", displayTime(thread.latestTime, "full")]] as const).map(([key, value]) => (
              <div key={key} className="space-y-1 py-3">
                <dt className="text-xs text-brand-text-muted">{adminText(key)}</dt>
                <dd className="text-brand-text [overflow-wrap:anywhere]">{value || "—"}</dd>
              </div>
            ))}
          </dl>
          {onProfile ? <Dialog.Close asChild><Button type="button" variant="outline" className="mt-4" onClick={() => onProfile(thread.uid)}>{adminText("Open user profile")}</Button></Dialog.Close> : null}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

type AttachmentReader = (uid: string, messageId: string, signal: AbortSignal) => Promise<Blob>;

type ChatActions = {
  loadAttachment: AttachmentReader;
  headingRef: React.RefObject<HTMLHeadingElement | null>;
  draft: string;
  pending?: PendingSupportReply;
  busy: boolean;
  canReply: boolean;
  storageReady: boolean;
  storageFault: boolean;
  onBack: () => void;
  onRefresh: () => void;
  refreshing: boolean;
  onDraft: (uid: string, text: string) => void;
  onSend: (uid: string) => void;
  onRead: (uid: string) => void;
  onProfile?: (uid: string) => void;
};

function Chat({ thread, actions }: { thread: SupportThread; actions: ChatActions }) {
  const scroller = useRef<HTMLDivElement>(null);
  const followLatest = useRef(true);
  const lastMessage = thread.messages.at(-1);
  // Jump to the latest when opening a thread, but leave staff reading older messages where they are.
  useLayoutEffect(() => {
    if (scroller.current && followLatest.current) scroller.current.scrollTop = scroller.current.scrollHeight;
  }, [lastMessage?.id, lastMessage?.time, thread.messages.length]);
  const expired = !!actions.pending && supportReplyRetryExpired(actions.pending);
  const canSend = actions.canReply && actions.storageReady && !actions.busy && !expired && !!actions.draft.trim();
  return (
    <>
      <header className="flex min-w-0 items-center gap-1.5 border-b border-brand-border px-2 py-2 sm:gap-2 sm:px-4">
        <Button type="button" size="sm" variant="ghost" className="size-10 shrink-0 p-0 sm:hidden" aria-label={adminText("Back to conversations")} onClick={actions.onBack}>
          <ArrowLeft aria-hidden="true" size={18} />
        </Button>
        <div className="min-w-0 flex-1">
          <h3 ref={actions.headingRef} tabIndex={-1} title={thread.email || thread.uid} className="truncate text-sm font-semibold text-brand-text outline-none">{thread.email || thread.uid}</h3>
          <p className={cn("text-xs", thread.unanswered > 0 ? "text-brand-warning" : "text-brand-text-muted")}>
            {thread.unanswered > 0 ? adminText("Awaiting reply") : adminText("Replied")}
          </p>
        </div>
        <Button type="button" variant="ghost" size="sm" className="size-9 shrink-0 p-0 sm:hidden"
          aria-label={adminText("Refresh queue")} disabled={actions.busy} onClick={actions.onRefresh}>
          <RefreshCw aria-hidden="true" size={15} className={actions.refreshing ? "animate-spin" : undefined} />
        </Button>
        {thread.adminUnreadCount > 0 ? <Button type="button" size="sm" variant="ghost" disabled={actions.busy}
          aria-label={adminText("Mark read")} className="min-h-10 shrink-0 gap-1 px-1.5 text-xs sm:px-2" onClick={() => actions.onRead(thread.uid)}>
          <CheckCheck aria-hidden="true" size={16} /><span className="hidden sm:inline">{adminText("Mark read")}</span>
        </Button> : null}
        <CustomerDetails thread={thread} onProfile={actions.onProfile} />
      </header>
      <div ref={scroller} role="region" aria-label={adminText("Conversation messages")} tabIndex={0} data-testid="admin-support-transcript"
        onScroll={(event) => {
          const el = event.currentTarget;
          followLatest.current = el.scrollHeight - el.clientHeight - el.scrollTop <= 80;
        }}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain bg-brand-bg px-3 py-3 focus-visible:outline-brand-accent sm:px-5">
        <ol className="space-y-2">
          {thread.messages.map((message, index) => {
            const previous = thread.messages[index - 1];
            const day = displayTime(message.time, "date");
            const incoming = message.from !== "admin";
            return <li key={String(message.id || index)} className="min-w-0">
              {day && day !== displayTime(previous?.time, "date") ? <p className="my-2 text-center text-[11px] tabular-nums text-brand-text-muted">{day}</p> : null}
              <div className={cn("flex min-w-0 flex-col gap-1", incoming ? "items-start" : "items-end")}>
                <div className={cn("max-w-[91%] rounded-lg px-3 py-2 sm:max-w-[78%]", incoming ? "rounded-bl-sm bg-brand-surface-2" : "rounded-br-sm bg-brand-accent/12")}>
                  <span className="sr-only">{adminText(incoming ? "Customer" : "Administrator")}: </span>
                  {message.content ? <p className="whitespace-pre-wrap text-sm leading-relaxed text-brand-text [overflow-wrap:anywhere]">{String(message.content ?? "")}</p> : null}
                  {incoming && isSupportAttachment(message.attachment) && typeof message.id === "string" ? <SupportImage load={signal => actions.loadAttachment(thread.uid, String(message.id), signal)} /> : null}
                </div>
                <time className="px-1 text-[10px] tabular-nums text-brand-text-muted">{displayTime(message.time, "clock")}</time>
              </div>
            </li>;
          })}
        </ol>
      </div>
      {actions.canReply ? (
        <form onSubmit={(event) => { event.preventDefault(); if (canSend) actions.onSend(thread.uid); }} className="shrink-0 border-t border-brand-border bg-brand-surface p-2 sm:p-3">
          {actions.storageFault || actions.pending ? <p role="status" className="mb-1.5 text-xs text-brand-warning">
            {adminText(actions.storageFault ? "Support reply storage is unavailable. Check the conversation before sending." :
              expired ? "Saved reply expired. Check the conversation before sending another reply." : "Support reply confirmation pending.")}
          </p> : null}
          <div className="flex min-w-0 items-end gap-2"><textarea value={actions.draft} onChange={event => actions.onDraft(thread.uid, event.target.value)}
            rows={2} maxLength={2000} readOnly={!!actions.pending} disabled={actions.busy || !actions.storageReady} aria-label={adminText("Reply to customer")} placeholder={adminText("Reply to customer")}
            className="min-h-16! min-w-0 flex-1 sm:min-h-20! resize-none rounded-md border border-brand-border bg-brand-bg px-2.5 py-2 text-sm text-brand-text outline-none focus:border-brand-accent sm:px-3" />
          <Button type="submit" size="sm" className="min-h-10 shrink-0" disabled={!canSend}>{adminText(actions.pending ? "Retry original reply" : "Send reply")}</Button></div>
        </form>
      ) : null}
    </>
  );
}

export function AdminSupportInbox({ threads, drafts, pendingReplies, storageReady, storageFault, busy, refreshing, canReply, loadAttachment, onRefresh, onDraft, onSend, onRead, onProfile }: {
  threads: SupportThread[];
  loadAttachment: AttachmentReader;
  drafts: Record<string, string>;
  pendingReplies: ReadonlyMap<string, PendingSupportReply>;
  storageReady: boolean;
  storageFault: boolean;
  busy: boolean;
  refreshing: boolean;
  canReply: boolean;
  onRefresh: () => void;
  onDraft: (uid: string, text: string) => void;
  onSend: (uid: string) => void;
  onRead: (uid: string) => void;
  onProfile?: (uid: string) => void;
}) {
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [activeUid, setActiveUid] = useState("");
  const [mobileChat, setMobileChat] = useState(false);
  const frameRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const focusTarget = useRef<"chat" | "search" | null>(null);
  const active = threads.find(thread => thread.uid === activeUid);
  const needle = search.trim().toLowerCase();
  const visible = threads.filter(thread => (!needle || thread.uid.toLowerCase().includes(needle) || thread.email.toLowerCase().includes(needle))
    && (filter === "all" || (filter === "awaiting" ? thread.unanswered > 0 : thread.adminUnreadCount > 0)));
  const showMobileChat = mobileChat && Boolean(active);
  useLayoutEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    const fitViewport = () => {
      const offset = Math.round(frame.getBoundingClientRect().top + window.scrollY + 12);
      frame.style.setProperty("--support-top", `${offset}px`);
    };
    fitViewport();
    const observer = new ResizeObserver(fitViewport);
    if (frame.parentElement) observer.observe(frame.parentElement);
    window.addEventListener("resize", fitViewport);
    return () => { observer.disconnect(); window.removeEventListener("resize", fitViewport); };
  }, []);
  useEffect(() => {
    if (focusTarget.current === "chat") headingRef.current?.focus();
    if (focusTarget.current === "search") searchRef.current?.focus();
    focusTarget.current = null;
  }, [activeUid, showMobileChat]);

  return (
    <div ref={frameRef} data-testid="admin-support-inbox" aria-label={adminText("Support messages")} role="region"
      className="grid h-[clamp(365px,calc(100dvh-var(--support-top,14rem)),780px)] min-w-0 overflow-hidden rounded-xl border border-brand-border bg-brand-surface sm:grid-cols-[minmax(185px,1fr)_minmax(0,2fr)] xl:grid-cols-[270px_minmax(0,1fr)]">
      <section aria-label={adminText("Conversations")} className={cn("min-h-0 min-w-0 flex-col sm:flex sm:border-r sm:border-brand-border", showMobileChat ? "hidden" : "flex")}>
        <div className="shrink-0 space-y-2 border-b border-brand-border p-2.5 sm:p-3">
          <div className="flex items-center justify-between gap-1">
            <h3 className="text-sm font-semibold text-brand-text">{adminText("Conversations")}</h3>
            <Button type="button" size="sm" variant="ghost" disabled={busy || refreshing} onClick={onRefresh} aria-label={adminText("Refresh queue")} className="size-9 shrink-0 p-0 sm:px-0" title={adminText("Refresh queue")}><RefreshCw aria-hidden="true" size={15} className={refreshing ? "animate-spin" : undefined} /></Button>
          </div>
          <div className="relative">
            <Search aria-hidden="true" size={15} className="pointer-events-none absolute inset-y-0 left-2.5 my-auto text-brand-text-muted" />
            <input ref={searchRef} value={search} onChange={event => setSearch(event.target.value)}
              aria-label={adminText("Search support by UID or email")} placeholder={adminText("Search UID or email")}
              className="h-10 w-full rounded-md border border-brand-border bg-brand-bg pl-8 pr-2 text-sm text-brand-text outline-none focus:border-brand-accent" />
          </div>
          <div className="flex min-w-0 gap-1 text-xs" role="group" aria-label={adminText("Conversation filter")}>
            {([["all", "All"], ["awaiting", "Awaiting reply"], ["unread", "Unread"]] as const).map(([id, label]) =>
              <button type="button" key={id} aria-pressed={id === filter} onClick={() => setFilter(id)}
                className={cn("min-h-9 rounded-md px-2 font-medium focus-visible:outline-brand-accent", id === filter ? "bg-brand-surface-hover text-brand-text" : "text-brand-text-muted hover:text-brand-text")}>
                {adminText(label)}
              </button>
            )}
          </div>
        </div>
        <ul className="min-h-0 flex-1 divide-y divide-brand-border/60 overflow-y-auto overscroll-contain">
          {visible.map((thread) => {
            const last = thread.messages.at(-1);
            const selected = thread.uid === activeUid;
            return <li key={thread.uid} className="min-w-0">
              <button type="button" aria-current={selected ? "true" : undefined} aria-label={thread.email || thread.uid}
                aria-description={thread.adminUnreadCount > 0 ? `${adminText("Unread")}: ${thread.adminUnreadCount}` : undefined}
                onClick={() => { if (activeUid !== thread.uid || !showMobileChat) focusTarget.current = "chat"; setActiveUid(thread.uid); setMobileChat(true); }}
                className={cn("block w-full min-w-0 border-l-2 px-2.5 py-2.5 text-left outline-none hover:bg-brand-surface-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-brand-accent", selected ? "border-brand-accent bg-brand-accent/10" : "border-transparent")}>
                <div className="flex min-w-0 items-baseline justify-between gap-2">
                  <span className={cn("truncate text-sm text-brand-text", thread.adminUnreadCount > 0 ? "font-semibold" : "font-medium")}>{thread.email || thread.uid}</span>
                  <time className="shrink-0 text-[10px] tabular-nums text-brand-text-muted">{displayTime(thread.latestTime, "compact")}</time>
                </div>
                <div className="mt-1 flex min-w-0 items-center gap-2">
                  <p className="min-w-0 flex-1 truncate text-xs text-brand-text-muted">{String(last?.content || (isSupportAttachment(last?.attachment) ? adminText("Photo attachment") : ""))}</p>
                  {thread.adminUnreadCount > 0 ? <span aria-label={`${adminText("Unread")}: ${thread.adminUnreadCount}`} className="shrink-0 rounded-full bg-brand-accent/15 px-1.5 text-[10px] font-semibold tabular-nums text-brand-accent">{thread.adminUnreadCount > 99 ? "99+" : thread.adminUnreadCount}</span> : null}
                </div>
              </button>
            </li>;
          })}
          {!visible.length ? <li className="p-4 text-sm text-brand-text-muted">{adminText(threads.length ? "No support conversations match this search." : "No support conversations")}</li> : null}
        </ul>
      </section>
      <section aria-label={adminText("Current conversation")} className={cn("min-h-0 min-w-0 flex-col sm:flex", showMobileChat ? "flex" : "hidden")}>
        {active ? <Chat key={active.uid} thread={active} actions={{
          loadAttachment,
          headingRef, draft: pendingReplies.get(active.uid)?.content ?? drafts[active.uid] ?? "",
          pending: pendingReplies.get(active.uid), storageReady, storageFault, busy: busy || refreshing, canReply, onDraft, onSend, onRead, onProfile, onRefresh, refreshing,
          onBack: () => { focusTarget.current = "search"; setMobileChat(false); },
        }} /> : <p className="m-auto px-5 text-center text-sm text-brand-text-muted">{adminText("Choose a conversation")}</p>}
      </section>
    </div>
  );
}
