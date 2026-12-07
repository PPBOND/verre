import { SquareTerminalIcon, XIcon } from "lucide-react";
import { useCallback, useRef, useState, type FormEvent, type PointerEvent } from "react";
import { useT } from "~/i18n";
import { useSshBackground } from "~/state/prefs";
import { Button } from "../ui/button";
import { SshSurface, terminalInvoke } from "./SshSurface";
import { terminalSize } from "./terminalFrame";

const DEFAULT_HEIGHT = 280;
const MIN_HEIGHT = 160;
const CHAT_ROOM = 236;
const MAX_INPUT = 64 * 1024;
let nextSessionId = 0;

type Connection = { id: number; target: string; ready: boolean };

export default function BottomSshTerminal() {
  const t = useT();
  const background = useSshBackground();
  const [open, setOpen] = useState(false);
  const [height, setHeight] = useState(DEFAULT_HEIGHT);
  const [target, setTarget] = useState("");
  const [active, setActive] = useState<Connection | null>(null);
  const [closing, setClosing] = useState(false);
  const [exit, setExit] = useState<number | null>(null);
  const [error, setError] = useState("");
  const content = useRef<HTMLDivElement>(null);
  const pane = useRef<HTMLElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const current = useRef<number | null>(null);
  const sending = useRef({ tail: Promise.resolve(), queued: 0 });

  async function connect(event: FormEvent) {
    event.preventDefault();
    const destination = target.trim();
    if (!destination || !content.current || closing || current.current !== null) return;
    const id = ++nextSessionId;
    current.current = id;
    const connecting = { id, target: destination, ready: false };
    const size = terminalSize(content.current);
    setActive(connecting);
    setExit(null);
    setError("");
    try {
      await terminalInvoke(id, { op: "connect", target: destination, background: parseInt(background.slice(1), 16), ...size });
      if (current.current === id) setActive({ ...connecting, ready: true });
      else await terminalInvoke(id, { op: "close" });
    } catch (failure) {
      if (current.current === id) {
        current.current = null;
        setActive(null);
        setError(String(failure));
      }
    }
  }

  async function close(fold: boolean) {
    const id = current.current;
    if (fold) {
      setOpen(false);
      toggle.current?.focus();
    }
    if (id === null) {
      setError("");
      return;
    }
    current.current = null;
    setClosing(true);
    setError("");
    try {
      await terminalInvoke(id, { op: "close" });
      setActive(null);
      setExit(null);
    } catch (failure) {
      current.current = id;
      setOpen(true);
      setError(String(failure));
    } finally {
      setClosing(false);
    }
  }

  const send = useCallback((id: number, text: string, paste = false) => {
    if (id !== current.current) return;
    const queue = sending.current;
    if (queue.queued >= 24 || text.length > MAX_INPUT || new TextEncoder().encode(text).length > MAX_INPUT) {
      setError(t("ssh.inputLimit"));
      return;
    }
    queue.queued++;
    queue.tail = queue.tail.then(async () => {
      if (id === current.current) await terminalInvoke(id, { op: "input", text, paste });
    }).catch((failure) => {
      if (id === current.current) setError(String(failure));
    }).finally(() => { queue.queued--; });
  }, [t]);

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

  return (
    <>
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
            className="absolute inset-x-0 -top-1.5 z-20 flex h-3 touch-none cursor-row-resize items-center justify-center outline-none focus-visible:bg-ring/30"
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
              const base = pane.current?.clientHeight ?? height;
              switch (event.key) {
                case "ArrowUp": setPaneHeight(base + 24); break;
                case "ArrowDown": setPaneHeight(base - 24); break;
                case "Home": setPaneHeight(MIN_HEIGHT); break;
                case "End": setPaneHeight(maxHeight()); break;
                default: return;
              }
              event.preventDefault();
            }}
          >
            <span className="h-0.5 w-9 rounded-full bg-muted-foreground/55" />
          </div>
          <div className="flex h-9 shrink-0 items-center gap-2 px-3 text-xs">
            <span className="shrink-0 font-medium">{t("ssh.title")}</span>
            {active ? <span className="min-w-0 truncate text-muted-foreground" title={active.target}>{active.target}</span> : null}
            <div className="ms-auto flex shrink-0 items-center gap-1.5">
              {exit !== null && <span role="status" className="text-muted-foreground">{t("ssh.exited", { code: exit })}</span>}
              {exit !== null && (
                <Button size="sm" variant="ghost" disabled={closing} onClick={() => void close(false)}>{t("ssh.newConnection")}</Button>
              )}
              <Button
                type="button" size="icon-sm" variant="ghost" disabled={closing}
                aria-label={t("ssh.close")} title={t("ssh.close")}
                onClick={() => void close(true)}
              >
                <XIcon />
              </Button>
            </div>
          </div>
          {error ? <p role="alert" className="shrink-0 truncate px-3 pb-1 text-xs text-error" title={error}>{error}</p> : null}
          <div ref={content} className="flex min-h-0 flex-1 flex-col">
            {active?.ready ? (
              <SshSurface id={active.id} background={background} send={send} onExit={setExit} onError={setError} />
            ) : (
              <form className="flex items-center gap-2 px-3 pt-3" onSubmit={(event) => void connect(event)}>
                <input
                  autoFocus
                  aria-label={t("ssh.host")}
                  placeholder={t("ssh.host")}
                  className="h-8 min-w-0 w-72 rounded-md border bg-background px-2.5 text-sm outline-none focus:border-ring"
                  autoComplete="off" autoCapitalize="off" spellCheck={false}
                  disabled={active !== null || closing} maxLength={255}
                  value={target} onChange={(event) => setTarget(event.target.value)}
                />
                <Button type="submit" size="sm" disabled={active !== null || closing || !target.trim()}>
                  {active ? t("conn.connecting") : t("ssh.connect")}
                </Button>
              </form>
            )}
          </div>
        </section>
      )}
      <div className="flex h-9 shrink-0 items-center justify-end px-2">
        <Button
          ref={toggle}
          type="button"
          size="icon-sm"
          variant="ghost"
          aria-label={t("ssh.title")}
          title={t("ssh.title")}
          aria-expanded={open}
          aria-controls={open ? "ssh-terminal-panel" : undefined}
          className="aria-expanded:bg-accent"
          onClick={() => setOpen(!open)}
        >
          <SquareTerminalIcon />
        </Button>
      </div>
    </>
  );
}
