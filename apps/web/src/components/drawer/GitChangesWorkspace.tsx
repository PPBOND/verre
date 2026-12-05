import { ChevronRightIcon, FileDiffIcon, FolderIcon, GitBranchIcon, PanelRightCloseIcon, PanelRightOpenIcon, RefreshCwIcon, XIcon } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { GitFileChange } from "~/api/types";
import { useT } from "~/i18n";
import { cn } from "~/lib/utils";
import { actions, useStore } from "~/state/store";
import { OpenFileButton } from "../OpenFileButton";
import { Button } from "../ui/button";
import { Spinner } from "../ui/primitives";
import { useHeaderChromeClass, useWindowDragProps } from "../WindowChrome";
import { Counts } from "./ChangesPanel";
import { GitReview } from "./GitReview";

type Node = { folders: Map<string, Node>; files: GitFileChange[] };
const branch = (): Node => ({ folders: new Map(), files: [] });
function changeTree(files: GitFileChange[]) {
  const root = branch();
  for (const file of files) {
    let current = root;
    for (const name of file.path.split("/").slice(0, -1)) {
      let folder = current.folders.get(name);
      if (!folder) { folder = branch(); current.folders.set(name, folder); }
      current = folder;
    }
    current.files.push(file);
  }
  return root;
}

const STATUS: Record<string, [string, string]> = {
  modified: ["M", "text-warning-foreground"], replaced: ["M", "text-warning-foreground"],
  added: ["A", "text-success-foreground"], untracked: ["U", "text-success-foreground"],
  deleted: ["D", "text-destructive-foreground"], renamed: ["R", "text-info-foreground"],
};

function Folder({ name, prefix, node, selected, select }: { name: string; prefix: string; node: Node; selected: string; select: (file: GitFileChange) => void }) {
  const [open, setOpen] = useState(() => selected.startsWith(prefix));
  return (
    <div>
      <button type="button" aria-expanded={open} title={prefix} onClick={() => setOpen(!open)}
        className="flex h-8 w-full items-center gap-1.5 rounded-md px-2 text-start text-xs hover:bg-accent">
        <ChevronRightIcon className={cn("size-3 shrink-0 text-muted-foreground", open && "rotate-90")} />
        <FolderIcon className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="truncate">{name}</span>
      </button>
      {open ? <div className="ms-3 border-s ps-1"><Tree node={node} prefix={prefix} selected={selected} select={select} /></div> : null}
    </div>
  );
}

function Tree({ node, prefix, selected, select }: { node: Node; prefix: string; selected: string; select: (file: GitFileChange) => void }) {
  return (
    <>
      {[...node.folders].map(([name, child]) =>
        <Folder key={name} name={name} node={child} prefix={`${prefix}${name}/`} selected={selected} select={select} />
      )}
      {node.files.map((file) => {
        const [letter, color] = STATUS[file.status] ?? ["?", "text-muted-foreground"];
        const name = file.path.slice(prefix.length);
        return (
          <button type="button" key={file.path} title={file.path} aria-current={selected === file.path || undefined}
            onClick={() => select(file)} className={cn("flex h-8 w-full min-w-0 items-center gap-2 rounded-md px-2 text-start text-xs hover:bg-accent", selected === file.path && "bg-accent")}>
            <span className={cn("w-3 shrink-0 font-mono font-semibold", color)} aria-hidden>{letter}</span>
            <span className="min-w-0 flex-1 truncate font-mono">{name}</span>
            <Counts additions={file.additions} deletions={file.deletions} />
          </button>
        );
      })}
    </>
  );
}

export function GitChangesWorkspace({ cwd, active, initialPath }: { cwd: string; active: boolean; initialPath?: string }) {
  const t = useT();
  const drag = useWindowDragProps();
  const chrome = useHeaderChromeClass("main");
  const status = useStore((s) => s.gitStatus[cwd]);
  const [selected, setSelected] = useState<GitFileChange>();
  const [treeVisible, setTreeVisible] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [revision, setRevision] = useState(0);
  const appliedPath = useRef<string | undefined>(undefined);
  const files = status?.files;
  const tree = useMemo(() => changeTree(files ?? []), [files]);

  useEffect(() => {
    if (active) void actions.refreshGitStatus(cwd);
  }, [active, cwd]);
  useEffect(() => {
    const requested = initialPath && files?.find((file) => file.path === initialPath);
    if (requested && appliedPath.current !== initialPath) {
      appliedPath.current = initialPath;
      setSelected(requested);
      return;
    }
    if (!initialPath) appliedPath.current = undefined;
    setSelected((current) => current ?? files?.[0]);
  }, [files, initialPath]);

  const refresh = async () => {
    setRefreshing(true);
    await actions.refreshGitStatus(cwd);
    setRevision((value) => value + 1);
    setRefreshing(false);
  };
  const file = files?.find((entry) => entry.path === selected?.path) ?? selected;
  const treeControl = t(treeVisible ? "changes.hideTree" : "changes.showTree");

  return (
    <section data-git-workspace data-right-drawer={active ? "changes" : undefined} className={cn("absolute inset-0 z-20 min-h-0 min-w-0 flex-col bg-background", active ? "flex" : "hidden")}>
      <header {...drag} className={cn("flex h-(--workspace-topbar-height) shrink-0 items-center gap-2 border-b px-3", chrome)}>
        <FileDiffIcon className="size-4 shrink-0 text-muted-foreground" />
        <span className="shrink-0 text-sm font-medium">{t("changes.title")}</span>
        {status?.branch ? <span className="flex min-w-0 items-center gap-1 truncate font-mono text-xs text-muted-foreground"><GitBranchIcon className="size-3 shrink-0" />{status.branch}</span> : null}
        <span className="flex-1" />
        <Button size="icon-sm" variant="ghost" aria-label={t("changes.refresh")} title={t("changes.refresh")} disabled={refreshing} onClick={() => void refresh()}>
          {refreshing ? <Spinner /> : <RefreshCwIcon />}
        </Button>
        <Button size="icon-sm" variant="ghost" aria-label={treeControl} title={treeControl} aria-expanded={treeVisible} onClick={() => setTreeVisible(!treeVisible)}>
          {treeVisible ? <PanelRightCloseIcon /> : <PanelRightOpenIcon />}
        </Button>
        <Button size="icon-sm" variant="ghost" aria-label={t("common.close")} title={t("common.close")} onClick={actions.closeDrawer}><XIcon /></Button>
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
            <Tree node={tree} prefix="" selected={file?.path ?? ""} select={setSelected} />
          </div>
        </aside>
      </div>
    </section>
  );
}
