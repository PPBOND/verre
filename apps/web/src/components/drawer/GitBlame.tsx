import { useCallback, useEffect, useRef, useState } from "react";
import { client } from "~/api/client";
import type { GitBlameRange, GitCommitSummary } from "~/api/types";
import { useT } from "~/i18n";
import { cn } from "~/lib/utils";
import { errorMessage } from "~/state/toast";
import { evictFarthest } from "./GitHistory";

/** Lines per cached block; a request covers whole blocks. */
const BLOCK = 200;
/** The core answers at most 2,000 lines per request. */
const MAX_BLOCKS_PER_REQUEST = 10;
const KEEP_BLOCKS = 40;
export const BLAME_WIDTH = "26ch";

/** A fixed-width local date, so the column lines up in every language. */
function day(seconds: number) {
  const date = new Date(seconds * 1000);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

type BlameState = {
  key: string; snapshot: string | null; blocks: Map<number, (GitBlameRange | undefined)[]>;
  commits: Map<string, GitCommitSummary>; lineCount: number | null; error: string | null;
  /** The core blamed another version of the file than the text on screen. */
  stale: boolean;
};

const emptyBlame = (key: string): BlameState => ({ key, snapshot: null, blocks: new Map(), commits: new Map(), lineCount: null, error: null, stale: false });

/**
 * Blame for the lines on screen of a work tree file. Blocks are cached under the snapshot the core
 * returns (HEAD plus the file's bytes); a new snapshot drops the old blocks, and replies for another
 * file or an earlier reload are ignored. `fileSnapshot` names the text on screen: a reply for other
 * bytes is not shown and stops further requests until the text is reloaded, so attributions never
 * land on lines they were not computed for.
 */
export function useBlame({ cwd, path, revision, fileSnapshot, enabled }: {
  cwd: string; path: string; revision: number; fileSnapshot: string | null; enabled: boolean;
}) {
  const key = JSON.stringify([cwd, path, revision, fileSnapshot, enabled]);
  const [stored, setState] = useState(() => emptyBlame(key));
  const state = stored.key === key ? stored : emptyBlame(key);
  const [range, setRangeState] = useState<[number, number]>([0, BLOCK]);
  const current = useRef(key);
  current.current = key;
  const center = useRef(0);
  center.current = Math.floor((range[0] + range[1]) / 2 / BLOCK);
  const inflight = useRef(new Set<string>());

  const fetchBlocks = useCallback((firstBlock: number, lastBlock: number) => {
    const tags: string[] = [];
    for (let block = firstBlock; block <= lastBlock; block += 1) tags.push(`${key}\n${block}`);
    for (const tag of tags) inflight.current.add(tag);
    client()
      .request("workspace.gitBlame", { cwd, path, startLine: firstBlock * BLOCK + 1, endLine: (lastBlock + 1) * BLOCK })
      .then((result) => setState((previous) => {
        if (current.current !== key) return previous;
        const base = previous.key === key ? previous : emptyBlame(key);
        if (fileSnapshot !== null && result.fileSnapshot !== undefined && result.fileSnapshot !== fileSnapshot) {
          return { ...base, stale: true };
        }
        const same = base.snapshot === null || base.snapshot === result.snapshot;
        const blocks = same ? new Map(base.blocks) : new Map<number, (GitBlameRange | undefined)[]>();
        for (let block = firstBlock; block <= lastBlock; block += 1) blocks.set(block, new Array(BLOCK));
        for (const range of result.ranges) {
          for (let line = range.startLine - 1; line < range.startLine - 1 + range.lineCount; line += 1) {
            const block = blocks.get(Math.floor(line / BLOCK));
            if (block) block[line % BLOCK] = range;
          }
        }
        evictFarthest(blocks, center.current, KEEP_BLOCKS);
        const commits = same && base.commits.size < 4096 ? new Map(base.commits) : new Map<string, GitCommitSummary>();
        for (const commit of result.commits) commits.set(commit.id, commit);
        return { key, snapshot: result.snapshot, blocks, commits, lineCount: result.lineCount, error: null, stale: false };
      }))
      .catch((error: unknown) => setState((previous) => {
        if (current.current !== key) return previous;
        return { ...(previous.key === key ? previous : emptyBlame(key)), error: errorMessage(error) };
      }))
      .finally(() => { for (const tag of tags) inflight.current.delete(tag); });
  }, [cwd, path, key, fileSnapshot]);

  useEffect(() => {
    if (!enabled || state.error || state.stale) return;
    const [first, end] = range;
    const lastLine = state.lineCount === null ? end : Math.min(end, state.lineCount);
    let run: number | null = null;
    const lastBlock = Math.floor(Math.max(first, lastLine - 1) / BLOCK);
    for (let block = Math.floor(first / BLOCK); block <= lastBlock + 1; block += 1) {
      const missing = block <= lastBlock && !state.blocks.has(block) && !inflight.current.has(`${key}\n${block}`);
      if (missing && run === null) run = block;
      const full = run !== null && block - run >= MAX_BLOCKS_PER_REQUEST;
      if (run !== null && (!missing || full)) {
        fetchBlocks(run, block - 1);
        run = missing ? block : null;
      }
    }
  }, [enabled, range, state, key, fetchBlocks]);

  const setRange = useCallback((first: number, end: number) => {
    setRangeState((previous) => previous[0] === first && previous[1] === end ? previous : [first, end]);
  }, []);
  const retry = useCallback(() => setState((previous) => previous.key === key ? { ...previous, error: null } : previous), [key]);
  const line = (index: number) => state.blocks.get(Math.floor(index / BLOCK))?.[index % BLOCK];
  return { state, setRange, retry, line };
}

export type Blame = ReturnType<typeof useBlame>;

/** The blame column of one source row: who changed it and when, on the first line of each run. */
export function BlameCell({ blame, index, onOpen }: { blame: Blame; index: number; onOpen: (id: string) => void }) {
  const t = useT();
  const range = blame.line(index);
  const style = { width: BLAME_WIDTH };
  const base = "box-content flex shrink-0 select-none items-center gap-2 self-stretch overflow-hidden whitespace-nowrap border-e border-s-2 px-1.5 text-start";
  if (!range) return <span aria-hidden style={style} className={cn(base, "border-s-transparent")} />;
  const previous = index > 0 ? blame.line(index - 1) : undefined;
  const first = !previous || previous.commit !== range.commit;
  if (!range.commit) {
    return (
      <span data-blame-uncommitted style={style} title={t("git.uncommitted")}
        className={cn(base, "border-s-warning bg-warning-surface text-warning-foreground")}>
        {first ? <span className="truncate">{t("git.uncommitted")}</span> : null}
      </span>
    );
  }
  const commit = blame.state.commits.get(range.commit);
  const title = commit
    ? [commit.subject, `${commit.authorName} · ${new Date(commit.authorTime * 1000).toLocaleString()}`, commit.id,
      range.sourcePath ? t("git.pathAtCommit", { path: range.sourcePath }) : ""].filter(Boolean).join("\n")
    : range.commit;
  return (
    <button type="button" style={style} data-blame-commit={range.commit} title={title} onClick={() => onOpen(range.commit!)}
      className={cn(base, "border-s-transparent text-muted-foreground hover:bg-accent hover:text-foreground", !first && "text-transparent hover:text-muted-foreground")}>
      <span className="shrink-0 tabular-nums">{commit ? day(commit.authorTime) : ""}</span>
      <span className="min-w-0 truncate">{commit ? `${commit.authorName} · ${commit.subject}` : range.commit.slice(0, 7)}</span>
    </button>
  );
}
