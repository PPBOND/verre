import { FileDiffIcon, GitBranchIcon, PanelRightCloseIcon, PanelRightOpenIcon, RefreshCwIcon, XIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { GitLogScope, GitStatusResult } from "~/api/types";
import { useT } from "~/i18n";
import { cn } from "~/lib/utils";
import { actions, useStore } from "~/state/store";
import { OpenFileButton } from "../OpenFileButton";
import { Button } from "../ui/button";
import { Spinner } from "../ui/primitives";
import { Segmented } from "../ui/segmented";
import { useHeaderChromeClass, useWindowDragProps } from "../WindowChrome";
import { ChangedFilesTree } from "./ChangedFilesTree";
import { CommitDetail, CommitList, commitCount, useGitLog } from "./GitHistory";
import { GitReview } from "./GitReview";

type Tab = "changes" | "history";

/** Repository history with the commit graph; the side pane shows the selected commit. */
function GitHistoryView({ cwd, status, revision, visible, sideVisible }: {
  cwd: string; status: GitStatusResult | undefined; revision: number; visible: boolean; sideVisible: boolean;
}) {
  const t = useT();
  const [scope, setScope] = useState<GitLogScope>("head");
  const [selected, setSelected] = useState<string | null>(null);
  const log = useGitLog({ cwd, scope, revision, graph: true });
  const { revalidate } = log;
  const seenStatus = useRef(status);

  useEffect(() => {
    if (seenStatus.current === status) return;
    seenStatus.current = status;
    if (status) revalidate();
  }, [status, revalidate]);

  if (status && !status.isRepo) {
    return <p className={cn("p-6 text-center text-sm text-muted-foreground", !visible && "hidden")}>{t("git.notRepo")}</p>;
  }
  return (
    <div data-git-history className={cn("flex min-h-0 flex-1", !visible && "hidden")}>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <div className="flex shrink-0 items-center gap-2 border-b px-3 py-1.5 text-xs">
          <Segmented
            value={scope}
            onChange={setScope}
            label={t("git.scope")}
            className="shrink-0 [&>button]:h-6 [&>button]:px-2"
            options={[
              { value: "head", label: t("git.scopeHead") },
              { value: "all", label: t("git.scopeAll") },
            ]}
          />
          <span className="flex-1" />
          <span className="truncate tabular-nums text-muted-foreground">{commitCount(log, t)}</span>
        </div>
        <CommitList key={log.key} log={log} graph selected={selected} onSelect={setSelected} />
      </div>
      <aside data-git-commit className={cn("w-[clamp(12rem,38%,24rem)] shrink-0 flex-col border-s", sideVisible ? "flex" : "hidden")}>
        {selected ? <CommitDetail cwd={cwd} id={selected} onSelect={setSelected} /> : (
          <p className="p-6 text-center text-xs text-muted-foreground">{t("git.pickCommit")}</p>
        )}
      </aside>
    </div>
  );
}

export function GitChangesWorkspace({ cwd, active, initialPath }: { cwd: string; active: boolean; initialPath?: string }) {
  const t = useT();
  const drag = useWindowDragProps();
  const chrome = useHeaderChromeClass("drawer", true);
  const status = useStore((s) => s.gitStatus[cwd]);
  const [selectedPath, setSelectedPath] = useState(initialPath);
  const [treeVisible, setTreeVisible] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [revision, setRevision] = useState(0);
  const [tab, setTab] = useState<Tab>("changes");
  const [historyMounted, setHistoryMounted] = useState(false);
  const files = status?.files;

  useEffect(() => {
    if (active) void actions.refreshGitStatus(cwd);
  }, [active, cwd]);
  useEffect(() => {
    if (!initialPath) return;
    setSelectedPath(initialPath);
    setTab("changes");
  }, [initialPath]);
  useEffect(() => {
    if (tab === "history") setHistoryMounted(true);
  }, [tab]);

  const refresh = async () => {
    setRefreshing(true);
    await actions.refreshGitStatus(cwd);
    setRevision((value) => value + 1);
    setRefreshing(false);
  };
  const file = files?.find((entry) => entry.path === selectedPath) ?? files?.[0];
  const sideControl = t(treeVisible ? (tab === "history" ? "git.hideDetail" : "changes.hideTree") : (tab === "history" ? "git.showDetail" : "changes.showTree"));

  return (
    <section data-git-workspace className={cn("min-h-0 min-w-0 flex-1 flex-col", active ? "flex" : "hidden")}>
      <header {...drag} className={cn("flex h-(--workspace-topbar-height) shrink-0 items-center gap-2 border-b px-3", chrome)}>
        <FileDiffIcon className="size-4 shrink-0 text-muted-foreground" />
        <Segmented
          value={tab}
          onChange={setTab}
          label={t("changes.gitTitle")}
          className="shrink-0 [&>button]:h-6 [&>button]:px-2"
          options={[
            { value: "changes", label: t("git.changes") },
            { value: "history", label: t("git.history") },
          ]}
        />
        {status?.branch ? <span className="flex min-w-0 items-center gap-1 truncate font-mono text-xs text-muted-foreground"><GitBranchIcon className="size-3 shrink-0" />{status.branch}</span> : null}
        <span className="flex-1" />
        <Button size="icon-sm" variant="ghost" aria-label={t("changes.refresh")} title={t("changes.refresh")} disabled={refreshing} onClick={() => void refresh()}>
          {refreshing ? <Spinner /> : <RefreshCwIcon />}
        </Button>
        <Button size="icon-sm" variant="ghost" aria-label={sideControl} title={sideControl} aria-expanded={treeVisible} onClick={() => setTreeVisible(!treeVisible)}>
          {treeVisible ? <PanelRightCloseIcon /> : <PanelRightOpenIcon />}
        </Button>
        <Button size="icon" variant="ghost" aria-label={t("common.close")} title={t("common.close")} onClick={actions.closeDrawer}><XIcon className="size-5" /></Button>
      </header>
      {historyMounted ? <GitHistoryView cwd={cwd} status={status} revision={revision} visible={tab === "history"} sideVisible={treeVisible} /> : null}
      <div className={cn("flex min-h-0 flex-1", tab !== "changes" && "hidden")}>
        <div data-git-diff className="flex min-h-0 min-w-0 flex-1 flex-col">
          {file ? (
            <>
              <div className="flex min-w-0 items-center gap-2 border-b px-3 py-1.5">
                <span className="min-w-0 flex-1 truncate font-mono text-xs" title={file.path}>{file.path}</span>
                {file.status !== "deleted" ? <OpenFileButton cwd={status?.root ?? cwd} path={file.path} /> : null}
              </div>
              <GitReview key={file.path} cwd={cwd} repoRoot={status?.root ?? cwd} file={file} revision={revision} visible={active && tab === "changes"} />
            </>
          ) : status ? <p className="p-6 text-center text-sm text-muted-foreground">{t("changes.clean")}</p> : <Spinner className="mx-auto mt-6" />}
        </div>
        <aside data-git-tree className={cn("w-[clamp(8rem,28%,19rem)] shrink-0 flex-col border-s", treeVisible ? "flex" : "hidden")}>
          <div className="shrink-0 border-b px-3 py-2 text-xs font-medium">{t("changes.workingTree", { n: files?.length ?? 0 })}</div>
          <div className="min-h-0 flex-1 overflow-auto p-2">
            <ChangedFilesTree files={files} selected={file?.path} onSelect={setSelectedPath} />
          </div>
        </aside>
      </div>
    </section>
  );
}
