import { ArrowLeftIcon, ChevronLeftIcon, ChevronRightIcon, CopyIcon, HistoryIcon, RefreshCwIcon } from "lucide-react";
import { type KeyboardEvent, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { client } from "~/api/client";
import type { GitCommitResult, GitCommitSummary, GitGraphRow, GitLogScope, GitRefLabel } from "~/api/types";
import type { GitGraphLine } from "~/api/bindings/GitGraphLine";
import { type Translate, useT } from "~/i18n";
import { relativeTime } from "~/lib/format";
import { cn, copyText } from "~/lib/utils";
import { errorMessage, toast } from "~/state/toast";
import { Button } from "../ui/button";
import { Spinner } from "../ui/primitives";

const PAGE = 100;
/** Pages kept in memory; the ones farthest from the viewport go first. */
const KEEP_PAGES = 30;
const ROW_HEIGHT = 28;
const OVERSCAN = 12;
const LANE_WIDTH = 12;
/** Graph lanes shown at once; wider graphs scroll sideways a window at a time. */
const MAX_LANES = 14;
const MIN_LANES = 4;
const GRAPH_COLORS = ["#3b82f6", "#f59e0b", "#10b981", "#ec4899", "#8b5cf6", "#06b6d4", "#ef4444", "#84cc16"];

/** `lanes` are the graph lanes the page's lines were drawn for. */
type Page = { commits: GitCommitSummary[]; graph: GitGraphRow[]; full: boolean; stamp: number; lanes: LaneWindow };
/** Graph lanes; a `count` of 0 asks for no graph lines. */
export type LaneWindow = { start: number; count: number };
/** The core draws at most this many lanes per request. */
const LANE_REQUEST = 64;

/** Lanes to ask for: the shown ones plus a window's width on each side, so stepping sideways rarely refetches. */
function laneRequest(shown: LaneWindow): LaneWindow {
  if (!shown.count) return shown;
  const start = Math.max(0, shown.start - shown.count);
  return { start, count: Math.min(LANE_REQUEST, shown.start + shown.count * 2 - start) };
}

const covers = (drawn: LaneWindow, shown: LaneWindow) =>
  drawn.start <= shown.start && shown.start + shown.count <= drawn.start + drawn.count;
type LogState = {
  key: string; snapshot: string | null; pages: Map<number, Page>; loaded: number;
  complete: boolean; truncated: boolean; started: boolean; error: string | null; stamp: number;
};

const emptyLog = (key: string): LogState => ({
  key, snapshot: null, pages: new Map(), loaded: 0, complete: false, truncated: false, started: false, error: null, stamp: 0,
});

/** Drops the pages farthest from `center` until at most `keep` remain. */
export function evictFarthest<T>(pages: Map<number, T>, center: number, keep: number) {
  if (pages.size <= keep) return;
  const far = [...pages.keys()].sort((a, b) => Math.abs(b - center) - Math.abs(a - center));
  for (const page of far.slice(0, pages.size - keep)) pages.delete(page);
}

/**
 * Pages of repository or file history, fetched only for the rows on screen. Rows from an older
 * snapshot, folder, file or scope are dropped; replies to requests made for those are ignored.
 */
export function useGitLog({ cwd, path, scope, revision, graph = false }: {
  cwd: string; path?: string; scope?: GitLogScope; revision: number;
  /** Rows come with graph lines; nothing is fetched until the list reports the lanes it shows. */
  graph?: boolean;
}) {
  const key = JSON.stringify([cwd, path ?? null, scope ?? null, revision]);
  const [stored, setState] = useState(() => emptyLog(key));
  const state = stored.key === key ? stored : emptyLog(key);
  const [range, setRangeState] = useState<[number, number]>([0, PAGE]);
  const current = useRef(key);
  current.current = key;
  const center = useRef(0);
  center.current = Math.floor((range[0] + range[1]) / 2 / PAGE);
  const inflight = useRef(new Set<string>());
  const [lanes, setLaneState] = useState<LaneWindow>({ start: 0, count: 0 });

  const fetchPage = useCallback((index: number, stamp: number, wanted: LaneWindow) => {
    const tag = `${key}\n${index}\n${stamp}\n${wanted.start}\n${wanted.count}`;
    if (inflight.current.has(tag)) return;
    inflight.current.add(tag);
    const graphLanes = wanted.count ? { laneStart: wanted.start, laneCount: wanted.count } : {};
    client()
      .request("workspace.gitLog", { cwd, path, scope, start: index * PAGE, count: PAGE, ...graphLanes })
      .then((result) => setState((previous) => {
        if (current.current !== key) return previous;
        const base = previous.key === key ? previous : emptyLog(key);
        const pages = base.snapshot === null || base.snapshot === result.snapshot ? new Map(base.pages) : new Map<number, Page>();
        pages.set(index, {
          commits: result.commits, graph: result.graph, full: result.commits.length >= PAGE || result.complete, stamp, lanes: wanted,
        });
        evictFarthest(pages, center.current, KEEP_PAGES);
        return {
          ...base, snapshot: result.snapshot, pages, loaded: result.loaded, complete: result.complete,
          truncated: result.truncated, started: true, error: null,
        };
      }))
      .catch((error: unknown) => setState((previous) => {
        if (current.current !== key) return previous;
        const base = previous.key === key ? previous : emptyLog(key);
        return { ...base, started: true, error: errorMessage(error) };
      }))
      .finally(() => inflight.current.delete(tag));
  }, [cwd, path, scope, key]);

  useEffect(() => {
    if (state.error || (graph && !lanes.count)) return;
    const [first, end] = range;
    const wanted = new Set<number>();
    const last = Math.max(first + 1, state.complete ? Math.min(end, state.loaded) : end);
    for (let page = Math.floor(first / PAGE); page * PAGE < last; page += 1) wanted.add(page);
    if (!state.complete && end + PAGE / 2 >= state.loaded) wanted.add(Math.floor(state.loaded / PAGE));
    for (const page of wanted) {
      const have = state.pages.get(page);
      if (have?.full && have.stamp === state.stamp && covers(have.lanes, lanes)) continue;
      if (state.started && state.complete && page * PAGE >= state.loaded) continue;
      fetchPage(page, state.stamp, laneRequest(lanes));
    }
  }, [range, state, lanes, graph, fetchPage]);

  const setLanes = useCallback((start: number, count: number) => {
    setLaneState((previous) => previous.start === start && previous.count === count ? previous : { start, count });
  }, []);

  const setRange = useCallback((first: number, end: number) => {
    setRangeState((previous) => previous[0] === first && previous[1] === end ? previous : [first, end]);
  }, []);
  const retry = useCallback(() => setState((previous) => previous.key === key ? { ...previous, error: null } : previous), [key]);
  /** Asks again for the rows on screen, keeping them until the reply arrives. */
  const revalidate = useCallback(() => setState((previous) => previous.key === key ? { ...previous, stamp: previous.stamp + 1 } : previous), [key]);
  const row = (index: number) => {
    const page = state.pages.get(Math.floor(index / PAGE));
    const offset = index % PAGE;
    const commit = page?.commits[offset];
    if (!commit) return undefined;
    // Lines drawn for other lanes are kept until the page is fetched again, but not drawn.
    return { commit, graph: page.graph[offset], current: covers(page.lanes, lanes) };
  };
  const count = state.complete ? state.loaded : state.loaded + 1;
  return { key, state, count, row, setRange, retry, revalidate, lanes, setLanes };
}

export type GitLog = ReturnType<typeof useGitLog>;

const laneX = (lane: number, first: number) => (lane - first) * LANE_WIDTH + LANE_WIDTH / 2 + 2;

function graphPath(line: GitGraphLine, first: number) {
  const x = (lane: number) => laneX(lane, first);
  const middle = ROW_HEIGHT / 2;
  const from = x(line.from);
  const to = x(line.to);
  if (line.part === "through") return `M${from} 0V${ROW_HEIGHT}`;
  if (line.part === "top") {
    return from === to ? `M${from} 0V${middle}` : `M${from} 0C${from} ${middle * 0.7} ${to} ${middle * 0.3} ${to} ${middle}`;
  }
  return from === to
    ? `M${from} ${middle}V${ROW_HEIGHT}`
    : `M${from} ${middle}C${from} ${middle * 1.7} ${to} ${middle * 1.3} ${to} ${ROW_HEIGHT}`;
}

const graphColor = (index: number) => GRAPH_COLORS[index % GRAPH_COLORS.length];

/**
 * One row of the graph for lanes `first` to `first + lanes`. A node outside them is shown as an
 * arrow at that edge, so every commit stays visible while the lanes scroll.
 */
function GraphCell({ row, first, lanes, merge }: { row: GitGraphRow | undefined; first: number; lanes: number; merge: boolean }) {
  const width = lanes * LANE_WIDTH + 4;
  if (!row) return <span aria-hidden style={{ width }} className="shrink-0" />;
  const color = graphColor(row.color);
  const middle = ROW_HEIGHT / 2;
  const before = row.lane < first;
  const after = row.lane >= first + lanes;
  return (
    <svg aria-hidden width={width} height={ROW_HEIGHT} className="shrink-0 overflow-hidden" data-git-graph data-git-lane={row.lane}>
      {row.lines.map((line, index) => (
        <path key={index} d={graphPath(line, first)} stroke={graphColor(line.color)} strokeWidth={1.6} fill="none" strokeLinecap="round" />
      ))}
      {before ? <path d={`M7 ${middle - 4}L2 ${middle}L7 ${middle + 4}`} stroke={color} strokeWidth={2} fill="none" strokeLinecap="round" strokeLinejoin="round" data-git-offscreen="before" /> : null}
      {after ? <path d={`M${width - 7} ${middle - 4}L${width - 2} ${middle}L${width - 7} ${middle + 4}`} stroke={color} strokeWidth={2} fill="none" strokeLinecap="round" strokeLinejoin="round" data-git-offscreen="after" /> : null}
      {before || after ? null : (
        <circle cx={laneX(row.lane, first)} cy={middle} r={merge ? 3 : 3.5}
          fill={merge ? "var(--background)" : color} stroke={color} strokeWidth={1.6} />
      )}
    </svg>
  );
}

/** Moves the graph's lane window when the graph is wider than the lanes shown. */
function LaneBar({ first, shown, total, onMove }: { first: number; shown: number; total: number; onMove: (start: number) => void }) {
  const t = useT();
  const step = Math.max(1, Math.floor(shown / 2));
  return (
    <div className="flex shrink-0 items-center gap-1 border-b px-1.5 py-0.5 text-2xs text-muted-foreground" data-git-lanes>
      <Button size="icon-xs" variant="ghost" aria-label={t("git.lanesLeft")} title={t("git.lanesLeft")} disabled={first === 0} onClick={() => onMove(first - step)}>
        <ChevronLeftIcon />
      </Button>
      <span className="tabular-nums">{t("git.lanes", { from: first + 1, to: Math.min(total, first + shown), total })}</span>
      <Button size="icon-xs" variant="ghost" aria-label={t("git.lanesRight")} title={t("git.lanesRight")} disabled={first + shown >= total} onClick={() => onMove(first + step)}>
        <ChevronRightIcon />
      </Button>
    </div>
  );
}

const REF_STYLE: Record<GitRefLabel["kind"], string> = {
  head: "border-info/40 bg-info/10 text-info-foreground",
  branch: "border-info/40 bg-info/10 text-info-foreground",
  remote: "border-border bg-muted text-muted-foreground",
  tag: "border-warning/40 bg-warning-surface text-warning-foreground",
};

/** Ref badges; with `compact`, narrow lists show the first ref and how many more there are. */
export function RefLabels({ refs, className, compact }: { refs: GitRefLabel[]; className?: string; compact?: boolean }) {
  if (!refs.length) return null;
  return (
    <span className={cn("flex min-w-0 items-center gap-1", className)} title={refs.map((ref) => ref.name).join("\n")}>
      {refs.map((ref, index) => (
        <span key={`${ref.kind}:${ref.name}`}
          className={cn(
            "min-w-0 max-w-40 truncate rounded border px-1 font-mono text-2xs leading-4",
            REF_STYLE[ref.kind], ref.current && "font-semibold ring-1 ring-info/60",
            compact && index > 0 && "@max-[36rem]:hidden",
          )}>
          {ref.name}
        </span>
      ))}
      {compact && refs.length > 1 ? (
        <span className="shrink-0 rounded border px-1 text-2xs leading-4 text-muted-foreground @min-[36rem]:hidden">+{refs.length - 1}</span>
      ) : null}
    </span>
  );
}

/** An earlier path, shortened in the middle so a renamed directory near the top and the file name both stay visible. */
function PathLabel({ path }: { path: string }) {
  const slash = path.lastIndexOf("/");
  return (
    <span className="flex max-w-[40%] shrink-0 font-mono text-2xs text-info-foreground">
      {slash > 0 ? <span className="min-w-0 truncate">{path.slice(0, slash)}</span> : null}
      <span className="shrink-0">{path.slice(Math.max(slash, 0))}</span>
    </span>
  );
}

function commitTitle(commit: GitCommitSummary, t: Translate) {
  const lines = [commit.subject, `${commit.authorName} <${commit.authorEmail}>`, new Date(commit.authorTime * 1000).toLocaleString(), commit.id];
  if (commit.path) lines.push(t("git.pathAtCommit", { path: commit.path }));
  return lines.join("\n");
}

/** A windowed list of commits; only the rows on screen are rendered and requested. */
export function CommitList({ log, graph, selected, onSelect }: {
  log: GitLog; graph: boolean; selected: string | null; onSelect: (id: string) => void;
}) {
  const t = useT();
  const area = useRef<HTMLDivElement>(null);
  const [top, setTop] = useState(0);
  const [height, setHeight] = useState(600);
  const [width, setWidth] = useState(800);
  const { state, count, row, setRange, lanes: laneWindow, setLanes } = log;
  const first = Math.max(0, Math.floor(top / ROW_HEIGHT) - OVERSCAN);
  const end = Math.min(count, Math.ceil((top + height) / ROW_HEIGHT) + OVERSCAN);

  useLayoutEffect(() => {
    const element = area.current;
    if (!element) return;
    const update = () => {
      setHeight(element.clientHeight);
      setWidth(element.clientWidth);
      setTop(element.scrollTop);
    };
    const observer = new ResizeObserver(update);
    observer.observe(element);
    update();
    return () => observer.disconnect();
  }, []);
  useEffect(() => { setRange(first, end); }, [first, end, setRange]);

  // Lanes that fit beside the commit titles, at most MAX_LANES; the graph's full width scrolls.
  const fit = Math.max(MIN_LANES, Math.min(MAX_LANES, Math.floor((width * 0.3) / LANE_WIDTH)));
  let total = 1;
  if (graph) for (let index = first; index < end; index += 1) total = Math.max(total, row(index)?.graph?.width ?? 1);
  const laneStart = Math.max(0, Math.min(laneWindow.start, total - fit));
  const lanes = Math.min(fit, total);
  useEffect(() => { if (graph) setLanes(laneStart, fit); }, [graph, laneStart, fit, setLanes]);
  const moveLanes = (start: number) => setLanes(Math.max(0, Math.min(start, total - fit)), fit);
  /** Brings a commit's node into the lane window, centred, when it is outside. */
  const reveal = (lane: number | undefined) => {
    if (!graph || lane === undefined || (lane >= laneStart && lane < laneStart + fit)) return;
    moveLanes(lane - Math.floor(fit / 2));
  };

  function move(event: KeyboardEvent) {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const index = Number((event.target as HTMLElement).closest<HTMLElement>("[data-commit-row]")?.dataset.commitRow ?? -1);
    const next = row(index + (event.key === "ArrowDown" ? 1 : -1));
    if (index < 0 || !next) return;
    event.preventDefault();
    onSelect(next.commit.id);
    reveal(next.graph?.lane);
    const target = index + (event.key === "ArrowDown" ? 1 : -1);
    const element = area.current;
    if (!element) return;
    if (target * ROW_HEIGHT < element.scrollTop) element.scrollTop = target * ROW_HEIGHT;
    else if ((target + 1) * ROW_HEIGHT > element.scrollTop + element.clientHeight) element.scrollTop = (target + 1) * ROW_HEIGHT - element.clientHeight;
    requestAnimationFrame(() => element.querySelector<HTMLElement>(`[data-commit-row="${target}"]`)?.focus());
  }

  if (state.error && !state.pages.size) {
    return (
      <div className="flex flex-col items-center gap-3 px-6 py-10 text-center">
        <p className="text-sm text-muted-foreground">{t("git.loadFailed")}</p>
        <p className="max-w-full break-words text-xs text-destructive-foreground">{state.error}</p>
        <Button size="xs" variant="outline" onClick={log.retry}><RefreshCwIcon />{t("common.retry")}</Button>
      </div>
    );
  }
  if (state.started && state.complete && state.loaded === 0) {
    return <p className="p-6 text-center text-sm text-muted-foreground">{t("git.noCommits")}</p>;
  }

  const now = Date.now();
  return (
    <>
    {graph && total > fit ? <LaneBar first={laneStart} shown={fit} total={total} onMove={moveLanes} /> : null}
    <div ref={area} data-commit-list className="@container min-h-0 flex-1 overflow-auto" onScroll={(event) => setTop(event.currentTarget.scrollTop)} onKeyDown={move}
      onWheel={(event) => {
        if (!graph || total <= fit) return;
        const across = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : 0;
        const sideways = event.shiftKey ? event.deltaY || event.deltaX : across;
        if (sideways) moveLanes(laneStart + Math.sign(sideways));
      }}>
      <div role="list" style={{ height: count * ROW_HEIGHT, paddingTop: first * ROW_HEIGHT }}>
        {Array.from({ length: Math.max(0, end - first) }, (_, offset) => {
          const index = first + offset;
          const entry = row(index);
          if (!entry) {
            return (
              <div key={index} role="listitem" style={{ height: ROW_HEIGHT }} className="flex items-center gap-2 px-3 text-xs text-muted-foreground">
                {index >= state.loaded && !state.error ? <><Spinner className="size-3.5" />{t("common.loading")}</> : null}
                {state.error && index >= state.loaded ? (
                  <><span className="truncate text-destructive-foreground">{state.error}</span>
                    <Button size="xs" variant="ghost" onClick={log.retry}>{t("common.retry")}</Button></>
                ) : null}
              </div>
            );
          }
          const { commit } = entry;
          const active = commit.id === selected;
          return (
            <div key={index} role="listitem" style={{ height: ROW_HEIGHT }}>
              <button
                type="button"
                data-commit-row={index}
                data-commit-id={commit.id}
                aria-pressed={active}
                title={commitTitle(commit, t)}
                onClick={() => { onSelect(commit.id); reveal(entry.graph?.lane); }}
                className={cn(
                  "flex h-full w-full items-center gap-2 pe-3 text-start text-xs outline-none hover:bg-accent focus-visible:bg-accent",
                  !graph && "ps-3",
                  active && "bg-info/15 hover:bg-info/20",
                )}
              >
                {graph ? <GraphCell row={entry.current ? entry.graph : undefined} first={laneStart} lanes={lanes} merge={commit.parents.length > 1} /> : null}
                <span className="flex min-w-0 flex-1 items-center gap-1.5">
                  <RefLabels refs={commit.refs} className="max-w-[45%] shrink-0" compact />
                  <span className="truncate">{commit.subject}</span>
                  {commit.path ? <PathLabel path={commit.path} /> : null}
                </span>
                <span className="w-24 shrink-0 truncate text-muted-foreground @max-[30rem]:hidden">{commit.authorName}</span>
                <span className="w-12 shrink-0 text-end tabular-nums text-muted-foreground">{relativeTime(commit.authorTime * 1000, t, now)}</span>
                <span className="w-14 shrink-0 font-mono text-muted-foreground @max-[22rem]:hidden">{commit.id.slice(0, 7)}</span>
              </button>
            </div>
          );
        })}
      </div>
    </div>
    </>
  );
}

/** How much of the history is known so far, for the list's toolbar. */
export function commitCount(log: GitLog, t: Translate) {
  const { state } = log;
  if (!state.started) return "";
  if (state.truncated) return t("git.truncated", { n: state.loaded.toLocaleString() });
  return t(state.complete ? "git.commits" : "git.commitsMore", { n: state.loaded.toLocaleString() });
}

/** Commits that changed one file, following renames; `path` is relative to the repository root. */
export function FileHistory({ cwd, path, revision, selected, onSelect }: {
  cwd: string; path: string; revision: number; selected: string | null; onSelect: (id: string) => void;
}) {
  const t = useT();
  const log = useGitLog({ cwd, path, revision });
  return (
    <>
      <div className="flex shrink-0 items-center gap-2 border-b px-3 py-1.5 text-xs text-muted-foreground">
        <HistoryIcon className="size-3.5 shrink-0" />
        <span className="min-w-0 flex-1 truncate font-mono" title={path}>{path}</span>
        <span className="shrink-0 tabular-nums">{commitCount(log, t)}</span>
      </div>
      <CommitList key={log.key} log={log} graph={false} selected={selected} onSelect={onSelect} />
    </>
  );
}

const STATUS: Record<string, [string, string]> = {
  modified: ["M", "text-warning-foreground"], added: ["A", "text-success-foreground"],
  deleted: ["D", "text-destructive-foreground"], renamed: ["R", "text-info-foreground"],
};

type DetailState = { id: string; result: GitCommitResult | null; error: string | null };

/** One commit, read when it is opened: message, author, parents, refs and changed files. */
export function CommitDetail({ cwd, id, onSelect, onBack }: { cwd: string; id: string; onSelect?: (id: string) => void; onBack?: () => void }) {
  const t = useT();
  const [state, setState] = useState<DetailState>({ id, result: null, error: null });
  const [attempt, setAttempt] = useState(0);
  const shown = state.id === id ? state : { id, result: null, error: null };

  useEffect(() => {
    let cancelled = false;
    client()
      .request("workspace.gitCommit", { cwd, id })
      .then((result) => !cancelled && setState({ id, result, error: null }))
      .catch((error: unknown) => !cancelled && setState({ id, result: null, error: errorMessage(error) }));
    return () => { cancelled = true; };
  }, [cwd, id, attempt]);

  const { result, error } = shown;
  const [subject, ...body] = result?.message.replace(/\s+$/, "").split("\n") ?? [];
  const sameCommitter = result && result.committer.name === result.author.name && result.committer.email === result.author.email;
  const copyId = () => void copyText(id).then((ok) => ok && toast.success(t("common.copied")));

  return (
    <div data-commit-detail={id} className="flex min-h-0 flex-1 flex-col">
      {onBack ? (
        <div className="flex shrink-0 items-center gap-1 border-b px-1.5 py-1">
          <Button size="xs" variant="ghost" onClick={onBack}><ArrowLeftIcon />{t("git.back")}</Button>
        </div>
      ) : null}
      <div className="min-h-0 flex-1 overflow-auto px-3 py-3 text-xs">
        {error !== null ? (
          <div className="flex flex-col items-center gap-3 py-6 text-center">
            <p className="max-w-full break-words text-destructive-foreground">{error}</p>
            <Button size="xs" variant="outline" onClick={() => setAttempt((n) => n + 1)}><RefreshCwIcon />{t("common.retry")}</Button>
          </div>
        ) : !result ? <Spinner className="mx-auto mt-4 text-muted-foreground" /> : (
          <>
            <p className="whitespace-pre-wrap break-words text-sm font-medium">{subject}</p>
            {body.join("\n").trim() ? <p className="mt-2 whitespace-pre-wrap break-words text-muted-foreground">{body.join("\n").replace(/^\n+/, "")}</p> : null}
            <RefLabels refs={result.refs} className="mt-2 flex-wrap" />
            <dl className="mt-3 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
              <dt className="text-muted-foreground">{t("git.author")}</dt>
              <dd className="min-w-0 break-words" title={result.author.email}>{result.author.name} · {new Date(result.author.time * 1000).toLocaleString()}</dd>
              {sameCommitter ? null : (
                <>
                  <dt className="text-muted-foreground">{t("git.committer")}</dt>
                  <dd className="min-w-0 break-words" title={result.committer.email}>{result.committer.name} · {new Date(result.committer.time * 1000).toLocaleString()}</dd>
                </>
              )}
              <dt className="text-muted-foreground">{t("git.commit")}</dt>
              <dd className="flex min-w-0 items-center gap-1 font-mono">
                <span className="truncate" title={id}>{id.slice(0, 12)}</span>
                <button type="button" aria-label={t("git.copyId")} title={t("git.copyId")} onClick={copyId}
                  className="inline-flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground">
                  <CopyIcon className="size-3" />
                </button>
              </dd>
              {result.parents.length ? (
                <>
                  <dt className="text-muted-foreground">{t("git.parents")}</dt>
                  <dd className="flex min-w-0 flex-wrap gap-1 font-mono">
                    {result.parents.map((parent) => onSelect ? (
                      <button key={parent} type="button" title={parent} className="text-info-foreground hover:underline" onClick={() => onSelect(parent)}>{parent.slice(0, 7)}</button>
                    ) : <span key={parent} title={parent}>{parent.slice(0, 7)}</span>)}
                  </dd>
                </>
              ) : null}
            </dl>
            <p className="mt-4 mb-1 font-medium">{t("git.filesChanged", { n: result.files.length.toLocaleString() })}</p>
            <ul className="space-y-0.5">
              {result.files.map((file) => {
                const [letter, color] = STATUS[file.status] ?? ["M", "text-muted-foreground"];
                return (
                  <li key={file.path} className="flex min-w-0 items-center gap-2 font-mono" title={file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}>
                    <span className={cn("w-3 shrink-0 font-semibold", color)}>{letter}</span>
                    <span className="min-w-0 flex-1 truncate" dir="rtl"><bdi>{file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}</bdi></span>
                    {file.additions !== null ? <span className="shrink-0 text-success-foreground">+{file.additions}</span> : null}
                    {file.deletions !== null ? <span className="shrink-0 text-destructive-foreground">−{file.deletions}</span> : null}
                  </li>
                );
              })}
            </ul>
            {result.filesTruncated ? <p className="mt-2 text-muted-foreground">{t("git.filesTruncated")}</p> : null}
          </>
        )}
      </div>
    </div>
  );
}

/** The file's path relative to the repository root, or null when it lies outside `root`. */
export function repoRelativePath(root: string, cwd: string, resolvedPath: string) {
  const clean = (path: string) => path.replace(/^\\\\\?\\/, "").replace(/\\/g, "/").replace(/\/+$/, "");
  const absolute = /^(?:[A-Za-z]:\/|\/)/.test(clean(resolvedPath)) ? clean(resolvedPath) : `${clean(cwd)}/${clean(resolvedPath)}`;
  const base = clean(root);
  const windows = /^[A-Za-z]:\//.test(base);
  const inside = windows ? absolute.toLowerCase().startsWith(`${base.toLowerCase()}/`) : absolute.startsWith(`${base}/`);
  if (!inside) return null;
  const relative = absolute.slice(base.length + 1).split("/").filter((part) => part && part !== ".");
  return relative.includes("..") || !relative.length ? null : relative.join("/");
}
