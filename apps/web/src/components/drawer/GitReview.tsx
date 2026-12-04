import { useEffect, useMemo, useState } from "react";
import { client } from "~/api/client";
import type { GitFileChange, GitReviewResult } from "~/api/types";
import { useT } from "~/i18n";
import { cn } from "~/lib/utils";
import { errorMessage } from "~/state/toast";
import { useHighlighter } from "../chat/highlight";
import { Spinner } from "../ui/primitives";
import { overlaps, ReviewCode, ReviewControls, ReviewGutter, ReviewLines, useReview } from "./Review";

function GitReviewContent({ cwd, result }: { cwd: string; result: GitReviewResult }) {
  const t = useT();
  const highlight = useHighlighter();
  const language = result.path.split(".").at(-1);
  const oldPath = result.oldPath && result.oldPath !== result.path ? result.oldPath : undefined;
  const review = useReview({ cwd, path: result.path, oldPath, snapshot: result.snapshot, notes: result.notes });
  const [jump, setJump] = useState<{ index: number; request: number }>();
  const { groups, width } = useMemo(() => {
    let group = 0;
    let last = 0;
    const groups = result.rows.map((row, index) => {
      if (row.kind === "hunk") group = index;
      last = Math.max(last, row.oldLine ?? 0, row.newLine ?? 0);
      return String(group);
    });
    return { groups, width: `${Math.max(3, String(last).length)}ch` };
  }, [result.rows]);
  const hasRows = !result.binary && result.rows.length > 0;

  return (
    <>
      {oldPath ? <p className="break-all border-b px-3 py-1.5 font-mono text-xs text-muted-foreground">{oldPath} → {result.path}</p> : null}
      <ReviewControls review={review} onJump={(note) => {
        const index = result.rows.findIndex((row) => (note.side === "old" ? row.oldLine : row.newLine) === note.startLine);
        setJump((current) => ({ index, request: (current?.request ?? 0) + 1 }));
      }} />
      {hasRows ? (
        <div className="flex items-center gap-1.5 border-b px-2 py-1.5 text-2xs">
          <span className="rounded bg-diff-deletion px-1.5 py-0.5 text-diff-deletion-foreground">− {t("changes.before")}</span>
          <span className="rounded bg-diff-addition px-1.5 py-0.5 text-diff-addition-foreground">+ {t("changes.after")}</span>
        </div>
      ) : null}
      {!hasRows ? (
        <p className="px-3 py-2 text-xs text-muted-foreground">{t(result.binary ? "changes.binary" : "changes.noText")}</p>
      ) : (
        <ReviewLines
          count={result.rows.length}
          area={review.area}
          jump={jump}
          className="max-h-80"
          renderRow={(index, fixed) => {
            const row = result.rows[index]!;
            if (row.kind === "hunk" || row.kind === "meta") {
              return <div className="border-b border-border/60 px-2 text-muted-foreground">{row.text}</div>;
            }
            const selected = (row.oldLine !== null && overlaps(review.active, "old", row.oldLine)) ||
              (row.newLine !== null && overlaps(review.active, "new", row.newLine));
            return (
              <div className={cn(
                "flex border-s-2 border-transparent",
                row.kind === "added" && "border-diff-addition-foreground/60 bg-diff-addition",
                row.kind === "removed" && "border-diff-deletion-foreground/60 bg-diff-deletion",
                selected && "outline-1 -outline-offset-1 outline-info/60",
              )}>
                <ReviewGutter review={review} side="old" line={row.oldLine} width={width} group={groups[index]} />
                <ReviewGutter review={review} side="new" line={row.newLine} width={width} group={groups[index]} />
                <span aria-hidden className={cn("w-4 shrink-0 select-none text-center", row.kind === "added" ? "text-diff-addition-foreground" : "text-diff-deletion-foreground")}>
                  {row.kind === "added" ? "+" : row.kind === "removed" ? "−" : " "}
                </span>
                <ReviewCode text={row.text} highlight={highlight} language={language} fixed={fixed} />
              </div>
            );
          }}
        />
      )}
      {result.truncated ? <p className="border-t px-3 py-1.5 text-xs text-muted-foreground">{t("changes.truncated")}</p> : null}
    </>
  );
}

export function GitReview({ cwd, file }: { cwd: string; file: GitFileChange }) {
  const [state, setState] = useState<{ result: GitReviewResult } | { error: string } | null>(null);
  useEffect(() => {
    let active = true;
    setState(null);
    client().request("workspace.gitReview", { cwd, path: file.path, oldPath: file.oldPath ?? undefined })
      .then((result) => { if (active) setState({ result }); })
      .catch((err: unknown) => { if (active) setState({ error: errorMessage(err) }); });
    return () => { active = false; };
  }, [cwd, file.path, file.oldPath]);
  if (!state) return <Spinner className="mx-auto my-3 size-3.5 text-muted-foreground" />;
  if ("error" in state) return <p className="break-words px-3 py-2 text-xs text-destructive-foreground">{state.error}</p>;
  return <GitReviewContent key={state.result.snapshot} cwd={cwd} result={state.result} />;
}
