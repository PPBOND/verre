import { CornerDownLeftIcon, HistoryIcon, LoaderCircleIcon, ServerIcon, SquareTerminalIcon } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useT } from "~/i18n";
import { usePrefs } from "~/state/prefs";
import { Kbd } from "../ui/primitives";
import { sshHosts, type SshHost } from "./SshSurface";

type Row = { kind: "typed" | "recent" | "config"; target: string; detail: string };

const ICONS = { typed: CornerDownLeftIcon, recent: HistoryIcon, config: ServerIcon };

export function SshHostPicker({ connecting, error, onConnect, onDismiss }: {
  connecting: string | null;
  error: string;
  onConnect: (target: string) => void;
  onDismiss: () => void;
}) {
  const t = useT();
  const recent = usePrefs((state) => state.sshRecent);
  const [hosts, setHosts] = useState<SshHost[] | null>(null);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const card = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let live = true;
    sshHosts().then((found) => { if (live) setHosts(found); }, () => { if (live) setHosts([]); });
    return () => { live = false; };
  }, []);

  useEffect(() => {
    const onPointerDown = (event: globalThis.PointerEvent) => {
      if (connecting !== null) return;
      if (event.target instanceof Element && !card.current?.contains(event.target) && !event.target.closest("[data-ssh-picker-trigger]")) {
        onDismiss();
      }
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    return () => window.removeEventListener("pointerdown", onPointerDown, true);
  }, [connecting, onDismiss]);

  const rows = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const detail = new Map((hosts ?? []).map((host) => [host.alias, host.detail]));
    const matches = (target: string) => !needle || target.toLowerCase().includes(needle) || (detail.get(target) ?? "").toLowerCase().includes(needle);
    const out: Row[] = [];
    const typed = query.trim();
    if (typed && !/\s/.test(typed) && !recent.includes(typed) && !detail.has(typed)) out.push({ kind: "typed", target: typed, detail: "" });
    for (const target of recent) if (matches(target)) out.push({ kind: "recent", target, detail: detail.get(target) ?? "" });
    for (const host of hosts ?? []) if (!recent.includes(host.alias) && matches(host.alias)) out.push({ kind: "config", target: host.alias, detail: host.detail });
    return out;
  }, [hosts, query, recent]);

  const selected = Math.min(active, Math.max(0, rows.length - 1));
  useEffect(() => {
    list.current?.querySelector(`[data-row="${selected}"]`)?.scrollIntoView({ block: "nearest" });
  }, [selected]);

  const choose = (row: Row | undefined) => {
    if (row && !connecting) onConnect(row.target);
  };

  let section: Row["kind"] | null = null;
  const items: ReactNode[] = [];
  rows.forEach((row, index) => {
    if (row.kind !== section && row.kind !== "typed") {
      items.push(
        <div key={`h-${row.kind}`} role="presentation" className="px-2.5 pb-1 pt-2 text-[11px] font-medium text-muted-foreground/80">
          {t(row.kind === "recent" ? "ssh.recent" : "ssh.configHosts")}
        </div>,
      );
    }
    section = row.kind;
    const Icon = ICONS[row.kind];
    items.push(
      <div
        key={`${row.kind}-${row.target}`}
        id={`ssh-host-${index}`}
        data-row={index}
        role="option"
        aria-selected={index === selected}
        className="group flex h-8 cursor-pointer items-center gap-2.5 rounded-lg px-2.5 text-sm aria-selected:bg-accent aria-selected:text-accent-foreground"
        onMouseMove={() => setActive(index)}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => choose(row)}
      >
        <Icon className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="min-w-0 shrink truncate font-mono text-[13px]">
          {row.kind === "typed" ? t("ssh.connectTo", { target: row.target }) : row.target}
        </span>
        {row.detail ? <span className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground">{row.detail}</span> : <span className="flex-1" />}
        <kbd className="hidden shrink-0 items-center gap-1 text-[11px] text-muted-foreground group-aria-selected:inline-flex">
          {t("ssh.connect")} <CornerDownLeftIcon className="size-3" />
        </kbd>
      </div>,
    );
  });

  return (
    <div className="pointer-events-none absolute inset-x-0 top-12 z-40 flex justify-center px-3">
      <div
        ref={card}
        role="dialog"
        aria-label={t("ssh.title")}
        data-ssh-terminal-surface
        className="pointer-events-auto flex max-h-[min(22rem,52vh)] w-full max-w-xl flex-col overflow-hidden rounded-xl border border-border bg-popover text-popover-foreground shadow-xl"
      >
        <label className="flex h-11 shrink-0 items-center gap-2.5 border-b border-border/80 px-3.5">
          {connecting !== null ? (
            <LoaderCircleIcon className="size-4 shrink-0 animate-spin text-muted-foreground" />
          ) : (
            <SquareTerminalIcon className="size-4 shrink-0 text-muted-foreground" />
          )}
          <input
            autoFocus
            role="combobox"
            aria-expanded
            aria-controls="ssh-host-list"
            aria-activedescendant={rows.length ? `ssh-host-${selected}` : undefined}
            aria-label={t("ssh.host")}
            placeholder={t("ssh.host")}
            className="h-full min-w-0 flex-1 bg-transparent font-mono text-[13px] outline-none placeholder:font-sans placeholder:text-muted-foreground/70"
            autoComplete="off" autoCapitalize="off" spellCheck={false} maxLength={255}
            disabled={connecting !== null}
            value={connecting ?? query}
            onChange={(event) => { setQuery(event.target.value); setActive(0); }}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                if (rows.length) setActive((selected + (event.key === "ArrowDown" ? 1 : rows.length - 1)) % rows.length);
              } else if (event.key === "Enter") {
                event.preventDefault();
                choose(rows[selected]);
              } else if (event.key === "Escape" && connecting === null) {
                event.preventDefault();
                event.stopPropagation();
                onDismiss();
              }
            }}
          />
          {connecting !== null ? (
            <span className="shrink-0 text-xs text-muted-foreground">{t("ssh.connecting")}</span>
          ) : (
            <Kbd className="max-sm:hidden">Esc</Kbd>
          )}
        </label>
        {error ? <p role="alert" className="shrink-0 truncate border-b border-border/60 bg-error/5 px-3.5 py-1.5 text-xs text-error" title={error}>{error}</p> : null}
        <div ref={list} id="ssh-host-list" role="listbox" aria-label={t("ssh.title")} className="min-h-0 flex-1 overflow-y-auto p-1.5">
          {items}
          {hosts !== null && rows.length === 0 ? (
            <p className="px-2.5 py-4 text-xs text-muted-foreground">{t("ssh.noHosts")}</p>
          ) : null}
        </div>
      </div>
    </div>
  );
}
