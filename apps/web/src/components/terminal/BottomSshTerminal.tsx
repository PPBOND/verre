import { CheckIcon, ChevronDownIcon, LoaderCircleIcon, PlusIcon, ServerIcon, SquareTerminalIcon, XIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type PointerEvent, type ReactNode } from "react";
import { useT } from "~/i18n";
import { cn } from "~/lib/utils";
import { rememberSshTarget, useSshBackground } from "~/state/prefs";
import { Button } from "../ui/button";
import { SshHostPicker } from "./SshHostPicker";
import { SshSurface, terminalInvoke, type SshLogin } from "./SshSurface";
import { terminalSize } from "./terminalFrame";

const DEFAULT_HEIGHT = 280;
const MIN_HEIGHT = 160;
const CHAT_ROOM = 236;
const MAX_INPUT = 64 * 1024;
const MAX_SESSIONS = 8;
let nextSessionId = 0;

type Connection = {
  id: number;
  target: string;
  ready: boolean;
  exit: number | null;
  error: string;
};

type SendQueue = { tail: Promise<void>; queued: number };

function Action({ label, onClick, disabled, trigger, children }: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  trigger?: boolean;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      disabled={disabled}
      data-ssh-picker-trigger={trigger ? "" : undefined}
      className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-40 [&_svg]:size-3.5"
      onClick={onClick}
    >
      {children}
    </button>
  );
}

function StatusDot({ session }: { session: Connection }) {
  if (!session.ready) return <LoaderCircleIcon className="size-3 shrink-0 animate-spin text-muted-foreground" />;
  return <span className={cn("size-1.5 shrink-0 rounded-full", session.exit === null ? "bg-emerald-500" : "bg-muted-foreground/50")} />;
}

export default function BottomSshTerminal() {
  const t = useT();
  const background = useSshBackground();
  const [open, setOpen] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [height, setHeight] = useState(DEFAULT_HEIGHT);
  const [sessions, setSessions] = useState<Connection[]>([]);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [connecting, setConnecting] = useState<string | null>(null);
  const [closingIds, setClosingIds] = useState<ReadonlySet<number>>(new Set());
  const [pickerError, setPickerError] = useState("");
  const [menuOpen, setMenuOpen] = useState(false);
  const content = useRef<HTMLDivElement>(null);
  const pane = useRef<HTMLElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const liveIds = useRef(new Set<number>());
  const queues = useRef(new Map<number, SendQueue>());

  const selected = selectedId === null ? null : sessions.find((item) => item.id === selectedId) ?? null;
  const anyLive = sessions.some((item) => item.ready && item.exit === null);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (event: globalThis.PointerEvent) => {
      if (event.target instanceof Node && !menu.current?.contains(event.target)) setMenuOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        setMenuOpen(false);
      }
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [menuOpen]);

  const updateSession = useCallback((id: number, patch: Partial<Connection>) => {
    setSessions((list) => list.map((item) => (item.id === id ? { ...item, ...patch } : item)));
  }, []);

  const clearPickerError = useCallback(() => setPickerError(""), []);

  const dismissPicker = useCallback(() => {
    setPickerOpen(false);
    setPickerError("");
  }, []);

  const openPicker = useCallback(() => {
    setMenuOpen(false);
    setPickerError("");
    setPickerOpen(true);
  }, []);

  async function connect(login: SshLogin): Promise<boolean> {
    const destination = login.target;
    if (!content.current || liveIds.current.size >= MAX_SESSIONS || connecting !== null) return false;
    const id = ++nextSessionId;
    liveIds.current.add(id);
    const size = terminalSize(content.current);
    const created: Connection = { id, target: destination, ready: false, exit: null, error: "" };
    setConnecting(destination);
    setSessions((list) => [...list, created]);
    setPickerError("");
    setMenuOpen(false);
    try {
      await terminalInvoke(id, { op: "connect", ...login, background: parseInt(background.slice(1), 16), ...size });
      if (liveIds.current.has(id)) {
        updateSession(id, { ready: true });
        setSelectedId(id);
        setPickerOpen(false);
        rememberSshTarget(destination);
        return true;
      }
      await terminalInvoke(id, { op: "close" });
    } catch (failure) {
      if (liveIds.current.has(id)) {
        liveIds.current.delete(id);
        queues.current.delete(id);
        setSessions((list) => list.filter((item) => item.id !== id));
        setPickerError(String(failure));
      }
    } finally {
      setConnecting(null);
    }
    return false;
  }

  async function closeSession(id: number, foldWhenEmpty: boolean) {
    if (!liveIds.current.has(id)) return;
    liveIds.current.delete(id);
    queues.current.delete(id);
    const remaining = sessions.filter((item) => item.id !== id);
    const shouldFold = foldWhenEmpty && remaining.length === 0;
    setMenuOpen(false);
    setClosingIds((set) => new Set(set).add(id));
    if (shouldFold) {
      setPickerOpen(false);
      setOpen(false);
      toggle.current?.focus();
    }
    try {
      await terminalInvoke(id, { op: "close" });
      setSessions((list) => list.filter((item) => item.id !== id));
      setSelectedId((current) => {
        if (current !== id) return current;
        const index = sessions.findIndex((item) => item.id === id);
        return remaining[Math.min(index, remaining.length - 1)]?.id ?? null;
      });
    } catch (failure) {
      liveIds.current.add(id);
      if (shouldFold) setOpen(true);
      updateSession(id, { error: String(failure) });
    } finally {
      setClosingIds((set) => {
        const next = new Set(set);
        next.delete(id);
        return next;
      });
    }
  }

  function closeCurrent() {
    setMenuOpen(false);
    if (selected) {
      void closeSession(selected.id, true);
      return;
    }
    setPickerError("");
    setPickerOpen(false);
    setOpen(false);
    toggle.current?.focus();
  }

  const send = useCallback((id: number, text: string, paste = false) => {
    if (!liveIds.current.has(id)) return;
    let queue = queues.current.get(id);
    if (!queue) {
      queue = { tail: Promise.resolve(), queued: 0 };
      queues.current.set(id, queue);
    }
    // A UTF-16 unit encodes to at most 3 UTF-8 bytes, so keystrokes skip the byte count.
    if (queue.queued >= 24 || text.length > MAX_INPUT || (text.length * 3 > MAX_INPUT && new TextEncoder().encode(text).length > MAX_INPUT)) {
      updateSession(id, { error: t("ssh.inputLimit") });
      return;
    }
    queue.queued++;
    queue.tail = queue.tail.then(async () => {
      if (liveIds.current.has(id)) await terminalInvoke(id, { op: "input", text, paste });
    }).catch((failure) => {
      if (liveIds.current.has(id)) updateSession(id, { error: String(failure) });
    }).finally(() => { queue.queued--; });
  }, [t, updateSession]);

  const onSessionExit = useCallback((id: number, code: number) => {
    updateSession(id, { exit: code });
  }, [updateSession]);

  const onSessionError = useCallback((id: number, message: string) => {
    updateSession(id, { error: message });
  }, [updateSession]);

  const maxHeight = () => {
    const available = pane.current?.parentElement?.clientHeight ?? window.innerHeight;
    return Math.floor(Math.min(available * 0.7, available - CHAT_ROOM));
  };
  const setPaneHeight = (next: number) => setHeight(Math.min(maxHeight(), Math.max(MIN_HEIGHT, next)));
  const drag = useRef<{ id: number; y: number; height: number } | null>(null);
  const guide = useRef<HTMLDivElement>(null);
  const finish = (event: PointerEvent<HTMLDivElement>) => {
    const start = drag.current;
    if (!start || start.id !== event.pointerId) return;
    drag.current = null;
    if (guide.current) guide.current.hidden = true;
    if (event.type === "pointerup" && event.clientY !== start.y) {
      setPaneHeight(start.height + start.y - event.clientY);
    }
  };

  const live = selected?.ready === true;

  return (
    <>
      {open && pickerOpen ? (
        <SshHostPicker
          connecting={connecting}
          error={pickerError}
          onConnect={connect}
          onClearError={clearPickerError}
          onDismiss={dismissPicker}
        />
      ) : null}
      {open && (
        <section
          id="ssh-terminal-panel"
          ref={pane}
          aria-label={t("ssh.title")}
          data-ssh-terminal-surface
          className="relative flex min-h-0 shrink-0 flex-col border-t border-border bg-background"
          style={{ height: `min(${height}px, 70%, calc(100% - ${CHAT_ROOM}px))` }}
        >
          <div
            ref={guide}
            hidden
            aria-hidden
            className="pointer-events-none absolute inset-x-0 top-0 z-30 h-0.5 bg-ring will-change-transform"
          />
          <div
            role="separator"
            aria-orientation="horizontal"
            aria-label={t("ssh.resize")}
            aria-valuenow={height}
            aria-valuemin={MIN_HEIGHT}
            aria-valuemax={maxHeight()}
            tabIndex={0}
            className="absolute inset-x-0 -top-1 z-20 h-2 touch-none cursor-row-resize outline-none transition-colors hover:bg-ring/25 focus-visible:bg-ring/40"
            onPointerDown={(event) => {
              if (event.button !== 0 || drag.current || !pane.current) return;
              event.preventDefault();
              event.currentTarget.setPointerCapture(event.pointerId);
              drag.current = { id: event.pointerId, y: event.clientY, height: pane.current.clientHeight };
              if (guide.current) {
                guide.current.style.transform = "";
                guide.current.hidden = false;
              }
            }}
            onPointerMove={(event) => {
              const start = drag.current;
              if (!start || start.id !== event.pointerId || !guide.current) return;
              const next = Math.min(maxHeight(), Math.max(MIN_HEIGHT, start.height + start.y - event.clientY));
              guide.current.style.transform = `translateY(${start.height - next}px)`;
            }}
            onPointerUp={finish}
            onPointerCancel={finish}
            onLostPointerCapture={finish}
            onDoubleClick={() => setPaneHeight(DEFAULT_HEIGHT)}
            onKeyDown={(event) => {
              const clamp = (next: number) => Math.min(maxHeight(), Math.max(MIN_HEIGHT, next));
              switch (event.key) {
                case "ArrowUp": setHeight((current) => clamp(current + 24)); break;
                case "ArrowDown": setHeight((current) => clamp(current - 24)); break;
                case "Home": setHeight(MIN_HEIGHT); break;
                case "End": setHeight(maxHeight()); break;
                default: return;
              }
              event.preventDefault();
            }}
          />
          <header className="flex h-8 shrink-0 items-center justify-between gap-2 border-b border-border/60 bg-muted/25 px-2 select-none">
            <div className="flex min-w-0 items-center gap-2">
              {sessions.length > 0 ? (
                <div ref={menu} className="relative min-w-0">
                  <button
                    type="button"
                    aria-haspopup="menu"
                    aria-expanded={menuOpen}
                    aria-label={t("ssh.switchHost")}
                    title={t("ssh.switchHost")}
                    className={cn(
                      "inline-flex h-6 max-w-60 items-center gap-1.5 rounded-md border border-transparent px-1.5 text-xs transition-colors",
                      "hover:bg-accent hover:text-foreground",
                      menuOpen && "border-border/80 bg-accent text-foreground",
                    )}
                    onClick={() => setMenuOpen((was) => !was)}
                  >
                    {selected ? (
                      <>
                        <StatusDot session={selected} />
                        <span className="truncate font-mono text-xs">{selected.target}</span>
                      </>
                    ) : (
                      <>
                        <ServerIcon className="size-3.5 shrink-0 text-muted-foreground" />
                        <span className="truncate text-xs text-muted-foreground">{t("ssh.title")}</span>
                      </>
                    )}
                    {sessions.length > 1 ? (
                      <span className="shrink-0 rounded bg-muted px-1 font-mono text-[10px] leading-4 text-muted-foreground">
                        {sessions.length}
                      </span>
                    ) : null}
                    <ChevronDownIcon className="size-3 shrink-0 text-muted-foreground" />
                  </button>
                  {menuOpen ? (
                    <div
                      role="menu"
                      aria-label={t("ssh.switchHost")}
                      className="absolute left-0 top-full z-30 mt-1 w-64 max-w-[calc(100vw-2rem)] overflow-hidden rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-md"
                    >
                      <div role="presentation" className="px-2 py-1 text-[11px] font-medium text-muted-foreground/80">
                        {t("ssh.sessions")}
                      </div>
                      <div className="max-h-48 overflow-y-auto">
                        {sessions.map((session) => {
                          const current = session.id === selectedId;
                          return (
                            <div
                              key={session.id}
                              className={cn(
                                "group flex h-7 items-center gap-1 rounded-md pr-1",
                                current ? "bg-accent text-accent-foreground" : "hover:bg-accent/60",
                              )}
                            >
                              <button
                                type="button"
                                role="menuitemradio"
                                aria-checked={current}
                                className="flex min-w-0 flex-1 items-center gap-2 px-2 text-left text-xs"
                                onClick={() => {
                                  setSelectedId(session.id);
                                  setPickerOpen(false);
                                  setMenuOpen(false);
                                }}
                              >
                                <StatusDot session={session} />
                                <span className="min-w-0 flex-1 truncate font-mono text-xs">{session.target}</span>
                                {current ? <CheckIcon className="size-3 shrink-0 text-muted-foreground" /> : null}
                              </button>
                              <button
                                type="button"
                                aria-label={`${t("ssh.disconnect")} ${session.target}`}
                                title={t("ssh.disconnect")}
                                disabled={closingIds.has(session.id)}
                                className="inline-flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground/70 transition-colors hover:bg-background/80 hover:text-foreground disabled:opacity-40"
                                onClick={(event) => {
                                  event.stopPropagation();
                                  void closeSession(session.id, true);
                                }}
                              >
                                <XIcon className="size-3" />
                              </button>
                            </div>
                          );
                        })}
                      </div>
                      <div className="my-1 h-px bg-border/60" />
                      <button
                        type="button"
                        role="menuitem"
                        data-ssh-picker-trigger=""
                        disabled={sessions.length >= MAX_SESSIONS}
                        className="flex h-7 w-full items-center gap-2 rounded-md px-2 text-xs text-foreground transition-colors hover:bg-accent disabled:opacity-40"
                        onClick={openPicker}
                      >
                        <PlusIcon className="size-3.5 text-muted-foreground" />
                        <span>{t("ssh.newConnection")}</span>
                      </button>
                    </div>
                  ) : null}
                </div>
              ) : (
                <span className="inline-flex items-center gap-1.5 px-1 text-xs font-medium text-muted-foreground">
                  <SquareTerminalIcon className="size-3.5 shrink-0" />
                  <span>{t("ssh.title")}</span>
                </span>
              )}
              {live && selected.exit !== null ? (
                <span role="status" className="truncate text-[11px] text-muted-foreground">
                  {t("ssh.exited", { code: selected.exit })}
                </span>
              ) : null}
            </div>
            <div className="flex shrink-0 items-center gap-0.5">
              <Action
                label={t("ssh.newConnection")}
                disabled={sessions.length >= MAX_SESSIONS}
                trigger
                onClick={openPicker}
              >
                <PlusIcon />
              </Action>
              <Action
                label={t("ssh.close")}
                disabled={selected !== null && closingIds.has(selected.id)}
                onClick={closeCurrent}
              >
                <XIcon />
              </Action>
            </div>
          </header>
          <div ref={content} className="relative flex min-h-0 flex-1 flex-col">
            {live ? (
              <SshSurface
                key={selected.id}
                id={selected.id}
                background={background}
                send={send}
                onExit={onSessionExit}
                onError={onSessionError}
              />
            ) : (
              <div className="flex flex-1 items-center justify-center px-4">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  data-ssh-picker-trigger=""
                  onClick={openPicker}
                >
                  <PlusIcon className="size-3.5" />
                  {t("ssh.newConnection")}
                </Button>
              </div>
            )}
            {live && selected.error ? (
              <p role="alert" className="absolute bottom-2 left-3 max-w-[70%] truncate rounded-md border border-border/80 bg-background/95 px-2 py-1 text-xs text-error shadow-xs" title={selected.error}>
                {selected.error}
              </p>
            ) : null}
          </div>
        </section>
      )}
      <div className="flex h-9 shrink-0 items-center justify-end px-2">
        <Button
          ref={toggle}
          type="button"
          size="icon-sm"
          variant="ghost"
          data-ssh-picker-trigger=""
          aria-label={t("ssh.title")}
          title={t("ssh.title")}
          aria-expanded={open}
          aria-controls={open ? "ssh-terminal-panel" : undefined}
          className="relative aria-expanded:bg-accent"
          onClick={() => {
            const next = !open;
            setMenuOpen(false);
            setOpen(next);
            setPickerOpen(next && sessions.length === 0);
          }}
        >
          <SquareTerminalIcon />
          {anyLive && !open ? <span className="absolute right-1 top-1 size-1.5 rounded-full bg-emerald-500" /> : null}
        </Button>
      </div>
    </>
  );
}
