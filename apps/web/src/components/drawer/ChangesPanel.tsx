import { ChevronRightIcon, FileDiffIcon, GitBranchIcon, RefreshCwIcon, XIcon } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { Item, ToolContent } from "~/api/types";
import { type MessageKey, useT } from "~/i18n";
import { cn } from "~/lib/utils";
import { actions, useStore } from "~/state/store";
import { basename } from "~/lib/format";
import { ThreadCwdContext } from "../chat/threadContext";
import { DiffBlock, diffStats } from "../chat/ToolDetails";
import { OpenFileButton } from "../OpenFileButton";
import { Button } from "../ui/button";
import { Tip } from "../ui/overlay";
import { Spinner } from "../ui/primitives";
import { useHeaderChromeClass, useWindowDragProps } from "../WindowChrome";
import { GitReview } from "./GitReview";

type DiffContent = Extract<ToolContent, { type: "diff" }>;

export interface EditedFile {
  path: string;
  additions: number;
  deletions: number;
  blocks: DiffContent[];
}

const EDIT_KINDS = new Set(["edit", "delete", "move"]);

type BlockStats = { block: DiffContent; additions: number; deletions: number };
/** Items keep their identity until they change, so diff stats are computed once per item. */
const statsCache = new WeakMap<Item, BlockStats[]>();

function blockStats(item: Extract<Item, { type: "tool_call" }>) {
  let cached = statsCache.get(item);
  if (!cached) {
    cached = item.content.flatMap((block) => (block.type === "diff" ? [{ block, ...diffStats([block]) }] : []));
    statsCache.set(item, cached);
  }
  return cached;
}

/** Files this thread's own tool calls changed, for folders that are not Git repositories. */
export function editedFiles(items: Item[]): EditedFile[] {
  const files = new Map<string, EditedFile>();
  for (const item of items) {
    if (item.type !== "tool_call" || !EDIT_KINDS.has(item.kind) || item.status === "failed") continue;
    for (const { block, additions, deletions } of blockStats(item)) {
      const entry = files.get(block.path) ?? { path: block.path, additions: 0, deletions: 0, blocks: [] };
      entry.additions += additions;
      entry.deletions += deletions;
      entry.blocks.push(block);
      files.set(block.path, entry);
    }
  }
  return [...files.values()];
}

export function useEditedFiles(threadId: string, turnId?: string) {
  const items = useStore((s) => s.open[threadId]?.items);
  return useMemo(() => editedFiles(turnId ? (items ?? []).filter((item) => item.turnId === turnId) : items ?? []), [items, turnId]);
}

export function editedFilesByTurn(items: Item[]) {
  const byTurn = new Map<string, Item[]>();
  for (const item of items) {
    if (item.type !== "tool_call" || !item.turnId || !EDIT_KINDS.has(item.kind)) continue;
    const turn = byTurn.get(item.turnId);
    if (turn) turn.push(item);
    else byTurn.set(item.turnId, [item]);
  }
  return new Map([...byTurn].map(([id, entries]) => [id, editedFiles(entries)]));
}

export function TurnChangesCard({ files, turnId, onUndo }: { files: EditedFile[]; turnId: string; onUndo?: () => void }) {
  const t = useT();
  const additions = files.reduce((count, file) => count + file.additions, 0);
  const deletions = files.reduce((count, file) => count + file.deletions, 0);
  return (
    <div className="mt-2 overflow-hidden rounded-lg border bg-muted/35 text-xs">
      <details className="group/turn-changes" open>
        <summary className="flex min-h-8 cursor-pointer list-none flex-wrap items-center gap-x-2 gap-y-1 px-2 py-1 [&::-webkit-details-marker]:hidden">
          <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground group-open/turn-changes:rotate-90" />
          <span className="font-medium">{t("changes.pill", { n: files.length })}</span>
          <Counts additions={additions} deletions={deletions} />
          <span className="flex-1" />
          {onUndo ? <Button size="xs" variant="ghost-muted" onClick={(event) => { event.preventDefault(); onUndo(); }}>{t("changes.undo")}</Button> : null}
          <Button size="xs" variant="ghost-muted" onClick={(event) => { event.preventDefault(); actions.openChangesDrawer(turnId); }}>{t("changes.view")}</Button>
        </summary>
        <ul className="max-h-48 overflow-auto border-t p-1">
          {files.map((file) => (
            <li key={file.path}>
              <button type="button" title={file.path} onClick={() => actions.openChangesDrawer(turnId, file.path)}
                className="flex min-h-7 w-full min-w-0 items-center gap-2 rounded-md px-2 text-start hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring">
                <FileDiffIcon className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1 truncate font-mono"><span className="max-sm:hidden">{splitPath(file.path).dir}</span>{basename(file.path)}</span>
                <Counts additions={file.additions} deletions={file.deletions} />
              </button>
            </li>
          ))}
        </ul>
      </details>
    </div>
  );
}

const STATUS_LETTER: Record<string, string> = { modified: "M", added: "A", deleted: "D", renamed: "R", untracked: "U" };
const STATUS_CLASS: Record<string, string> = {
  modified: "text-warning-foreground",
  added: "text-success-foreground",
  untracked: "text-success-foreground",
  deleted: "text-destructive-foreground",
  renamed: "text-info-foreground",
};

function splitPath(path: string) {
  const index = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return index < 0 ? { dir: "", name: path } : { dir: path.slice(0, index + 1), name: path.slice(index + 1) };
}

function Counts({ additions, deletions }: { additions: number | null; deletions: number | null }) {
  if (!additions && !deletions) return null;
  return (
    <span className="shrink-0 font-mono text-xs tabular-nums">
      {additions ? <span className="text-diff-addition-foreground">+{additions}</span> : null}
      {additions && deletions ? " " : null}
      {deletions ? <span className="text-diff-deletion-foreground">−{deletions}</span> : null}
    </span>
  );
}

function FileRow({
  path,
  status,
  additions,
  deletions,
  open,
  onToggle,
  openCwd,
}: {
  path: string;
  status?: string;
  additions: number | null;
  deletions: number | null;
  open: boolean;
  onToggle: () => void;
  openCwd: string | null;
}) {
  const t = useT();
  const { dir, name } = splitPath(path);
  return (
    <div
      role="button"
      tabIndex={0}
      aria-expanded={open}
      onClick={onToggle}
      onKeyDown={(event) => {
        if (event.target === event.currentTarget && (event.key === "Enter" || event.key === " ")) {
          event.preventDefault();
          onToggle();
        }
      }}
      title={path}
      className="group/file flex h-8 cursor-pointer select-none items-center gap-2 rounded-md px-2 text-sm outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      <ChevronRightIcon className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform", open && "rotate-90")} />
      {status ? (
        <span
          className={cn("w-3 shrink-0 text-center font-mono text-[11px] font-semibold", STATUS_CLASS[status] ?? "text-muted-foreground")}
          title={t(`changes.status.${STATUS_LETTER[status] ? status : "other"}` as MessageKey)}
        >
          {STATUS_LETTER[status] ?? "?"}
        </span>
      ) : null}
      <span className="flex min-w-0 flex-1 items-baseline font-mono text-xs">
        <span className="truncate text-muted-foreground">{dir}</span>
        <span className="shrink-0 text-foreground">{name}</span>
      </span>
      <Counts additions={additions} deletions={deletions} />
      <OpenFileButton cwd={openCwd} path={path} className="opacity-0 group-hover/file:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100" />
    </div>
  );
}

function Expanded({ children }: { children: React.ReactNode }) {
  return <div className="mx-2 mt-0.5 mb-2 overflow-hidden rounded-lg border bg-muted/60 dark:bg-white/[0.02]">{children}</div>;
}

/** Read-only view of what changed in the thread's folder: Git's working tree, or this thread's own
 * edits when the folder is not a repository. */
export function ChangesPanel({ threadId, turnId, path }: { threadId: string; turnId?: string; path?: string }) {
  const t = useT();
  const drag = useWindowDragProps();
  const chromeClass = useHeaderChromeClass("drawer");
  const cwd = useStore((s) => (s.threads[threadId] ?? s.open[threadId]?.summary)?.cwd ?? null);
  const status = useStore((s) => (cwd ? s.gitStatus[cwd] : undefined));
  const edited = useEditedFiles(threadId, turnId);
  const [refreshing, setRefreshing] = useState(false);
  const [open, setOpen] = useState<Record<string, boolean>>(() => path ? { [`e:${path}`]: true } : {});

  const refresh = () => {
    if (!cwd) return;
    setRefreshing(true);
    setOpen({});
    void actions.refreshGitStatus(cwd).finally(() => setRefreshing(false));
  };

  useEffect(() => {
    if (!turnId) refresh();
  }, [cwd, turnId]);

  const repo = !turnId && status?.isRepo ? status : null;
  const files = repo?.files ?? [];
  const showEdited = edited.length > 0 && files.length === 0;
  const openCwd = repo?.root ?? cwd;

  return (
    <>
      <div {...drag} className={cn("flex h-(--workspace-topbar-height) shrink-0 items-center gap-2 border-b ps-4 pe-2", chromeClass)}>
        <FileDiffIcon className="size-4 shrink-0 text-muted-foreground" />
        <span className="text-sm font-medium">{t(turnId ? "changes.turn" : "changes.title")}</span>
        {repo?.branch ? (
          <span className="inline-flex min-w-0 items-center gap-1 text-xs text-muted-foreground" title={repo.root ?? undefined}>
            <GitBranchIcon className="size-3 shrink-0" />
            <span className="truncate font-mono">{repo.branch}</span>
          </span>
        ) : null}
        <span className="flex-1" />
        {!turnId ? <Tip label={t("changes.refresh")}>
          <Button size="icon-sm" variant="ghost" aria-label={t("changes.refresh")} disabled={!cwd || refreshing} onClick={refresh}>
            {refreshing ? <Spinner className="size-3.5" /> : <RefreshCwIcon />}
          </Button>
        </Tip> : null}
        <Tip label={t("common.close")}>
          <Button size="icon-sm" variant="ghost" aria-label={t("common.close")} onClick={actions.closeDrawer}>
            <XIcon />
          </Button>
        </Tip>
      </div>
      <ThreadCwdContext value={openCwd}>
        <div className="min-h-0 flex-1 overflow-y-auto p-2">
          {!cwd ? (
            <p className="px-2 py-6 text-center text-sm text-muted-foreground">{t("changes.noFolder")}</p>
          ) : status === undefined && refreshing ? (
            <div className="flex justify-center py-10">
              <Spinner className="text-muted-foreground" />
            </div>
          ) : (
            <>
              {files.length > 0 ? (
                <div className="mb-1 px-2 pt-1 pb-1.5 text-xs text-muted-foreground">{t("changes.workingTree", { n: files.length })}</div>
              ) : null}
              {files.map((file) => (
                <div key={file.path}>
                  <FileRow
                    path={file.path}
                    status={file.status}
                    additions={file.additions}
                    deletions={file.deletions}
                    open={!!open[`g:${file.path}`]}
                    onToggle={() => setOpen((current) => ({ ...current, [`g:${file.path}`]: !current[`g:${file.path}`] }))}
                    openCwd={openCwd}
                  />
                  {open[`g:${file.path}`] && cwd ? (
                    <Expanded>
                      <GitReview cwd={cwd} file={file} />
                    </Expanded>
                  ) : null}
                </div>
              ))}
              {showEdited ? (
                <>
                  <div className="mb-1 px-2 pt-1 pb-1.5 text-xs text-muted-foreground">
                    {turnId ? t("changes.pill", { n: edited.length }) : repo ? t("changes.cleanEdited") : t("changes.notRepo")}
                  </div>
                  {edited.map((file) => (
                    <div key={file.path}>
                      <FileRow
                        path={file.path}
                        additions={file.additions}
                        deletions={file.deletions}
                        open={!!open[`e:${file.path}`]}
                        onToggle={() => setOpen((current) => ({ ...current, [`e:${file.path}`]: !current[`e:${file.path}`] }))}
                        openCwd={cwd}
                      />
                      {open[`e:${file.path}`] ? (
                        <Expanded>
                          {file.blocks.map((block, index) => (
                            <div key={index} className={cn(index > 0 && "border-t")}>
                              <DiffBlock block={block} bare />
                            </div>
                          ))}
                        </Expanded>
                      ) : null}
                    </div>
                  ))}
                </>
              ) : null}
              {files.length === 0 && !showEdited ? (
                <p className="px-2 py-6 text-center text-sm text-muted-foreground">{repo ? t("changes.clean") : t("changes.notRepoEmpty")}</p>
              ) : null}
            </>
          )}
        </div>
      </ThreadCwdContext>
    </>
  );
}
