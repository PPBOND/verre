import { FileDiffIcon, GitBranchIcon, PanelRightCloseIcon, PanelRightOpenIcon, RefreshCwIcon, XIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { useT } from "~/i18n";
import { cn } from "~/lib/utils";
import { actions, useStore } from "~/state/store";
import { OpenFileButton } from "../OpenFileButton";
import { Button } from "../ui/button";
import { Spinner } from "../ui/primitives";
import { useHeaderChromeClass, useWindowDragProps } from "../WindowChrome";
import { ChangedFilesTree } from "./ChangedFilesTree";
import { GitReview } from "./GitReview";

export function GitChangesWorkspace({ cwd, active, initialPath }: { cwd: string; active: boolean; initialPath?: string }) {
  const t = useT();
  const drag = useWindowDragProps();
  const chrome = useHeaderChromeClass("drawer", true);
  const status = useStore((s) => s.gitStatus[cwd]);
  const [selectedPath, setSelectedPath] = useState(initialPath);
  const [treeVisible, setTreeVisible] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [revision, setRevision] = useState(0);
  const files = status?.files;

  useEffect(() => {
    if (active) void actions.refreshGitStatus(cwd);
  }, [active, cwd]);
  useEffect(() => {
    if (initialPath) setSelectedPath(initialPath);
  }, [initialPath]);

  const refresh = async () => {
    setRefreshing(true);
    await actions.refreshGitStatus(cwd);
    setRevision((value) => value + 1);
    setRefreshing(false);
  };
  const file = files?.find((entry) => entry.path === selectedPath) ?? files?.[0];
  const treeControl = t(treeVisible ? "changes.hideTree" : "changes.showTree");

  return (
    <section data-git-workspace className={cn("min-h-0 min-w-0 flex-1 flex-col", active ? "flex" : "hidden")}>
      <header {...drag} className={cn("flex h-(--workspace-topbar-height) shrink-0 items-center gap-2 border-b px-3", chrome)}>
        <FileDiffIcon className="size-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 truncate text-sm font-medium">{t("changes.gitTitle")}</span>
        {status?.branch ? <span className="flex min-w-0 items-center gap-1 truncate font-mono text-xs text-muted-foreground"><GitBranchIcon className="size-3 shrink-0" />{status.branch}</span> : null}
        <span className="flex-1" />
        <Button size="icon-sm" variant="ghost" aria-label={t("changes.refresh")} title={t("changes.refresh")} disabled={refreshing} onClick={() => void refresh()}>
          {refreshing ? <Spinner /> : <RefreshCwIcon />}
        </Button>
        <Button size="icon-sm" variant="ghost" aria-label={treeControl} title={treeControl} aria-expanded={treeVisible} onClick={() => setTreeVisible(!treeVisible)}>
          {treeVisible ? <PanelRightCloseIcon /> : <PanelRightOpenIcon />}
        </Button>
        <Button size="icon" variant="ghost" aria-label={t("common.close")} title={t("common.close")} onClick={actions.closeDrawer}><XIcon className="size-5" /></Button>
      </header>
      <div className="flex min-h-0 flex-1">
        <div data-git-diff className="flex min-h-0 min-w-0 flex-1 flex-col">
          {file ? (
            <>
              <div className="flex min-w-0 items-center gap-2 border-b px-3 py-1.5">
                <span className="min-w-0 flex-1 truncate font-mono text-xs" title={file.path}>{file.path}</span>
                {file.status !== "deleted" ? <OpenFileButton cwd={status?.root ?? cwd} path={file.path} /> : null}
              </div>
              <GitReview key={file.path} cwd={cwd} repoRoot={status?.root ?? cwd} file={file} revision={revision} visible={active} />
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
