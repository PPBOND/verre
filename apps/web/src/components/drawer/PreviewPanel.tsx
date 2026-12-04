import { ArrowLeftIcon, CodeIcon, CopyIcon, FileIcon, FolderOpenIcon, MessageSquareIcon, RefreshCwIcon, XIcon } from "lucide-react";
import { type RefObject, useEffect, useMemo, useRef, useState } from "react";
import { client } from "~/api/client";
import type { WorkspaceFileResult } from "~/api/types";
import { useT } from "~/i18n";
import { basename, formatBytes } from "~/lib/format";
import { cn, copyText } from "~/lib/utils";
import { actions, useIsLocalDesktop } from "~/state/store";
import { errorMessage, toast } from "~/state/toast";
import { useHighlighter } from "../chat/highlight";
import { Markdown } from "../chat/Markdown";
import { Button } from "../ui/button";
import { Tip } from "../ui/overlay";
import { Spinner } from "../ui/primitives";
import { Segmented } from "../ui/segmented";
import { useHeaderChromeClass, useWindowDragProps } from "../WindowChrome";
import { overlaps, ReviewCode, ReviewControls, ReviewGutter, ReviewLines, REVIEW_WINDOW_THRESHOLD, useReview } from "./Review";

const EXECUTABLE = /\.(?:exe|msi|dll|dmg|appimage|so|dylib|pkg|deb|rpm|iso)$/i;
const HIGHLIGHT_LIMIT = 64 * 1024;
const MARKDOWN_PAGE = 120;

type LoadState = { loading: true } | { loading: false; result: WorkspaceFileResult; error: null } | { loading: false; result: null; error: string };

/** Splits highlight.js output into lines, closing and reopening spans that cross a line break. */
function splitHighlighted(html: string) {
  const lines: string[] = [];
  const open: string[] = [];
  let current = "";
  let last = 0;
  for (const match of html.matchAll(/<span[^>]*>|<\/span>|\n/g)) {
    const index = match.index ?? 0;
    current += html.slice(last, index);
    last = index + match[0].length;
    if (match[0] === "\n") {
      lines.push(current + "</span>".repeat(open.length));
      current = open.join("");
    } else if (match[0] === "</span>") {
      open.pop();
      current += match[0];
    } else {
      open.push(match[0]);
      current += match[0];
    }
  }
  lines.push(current + html.slice(last));
  return lines;
}

function dropTrailingEmpty(lines: string[]) {
  return lines.length > 1 && lines.at(-1) === "" ? lines.slice(0, -1) : lines;
}

function SourceView({ text, language, line, jump, area, lastLine, review }: {
  text: string; language: string | undefined; line?: number;
  jump?: { index: number; request: number }; area: RefObject<HTMLDivElement | null>;
  lastLine: number; review: ReturnType<typeof useReview>;
}) {
  const highlight = useHighlighter();
  const plain = useMemo(() => dropTrailingEmpty(text.split(/\r?\n/)), [text]);
  const html = useMemo(() => {
    if (!highlight || !language || text.length > HIGHLIGHT_LIMIT || plain.length > REVIEW_WINDOW_THRESHOLD) return null;
    const whole = highlight(text.replace(/\r\n/g, "\n"), language);
    const lines = whole === null ? null : dropTrailingEmpty(splitHighlighted(whole));
    return lines?.length === plain.length ? lines : null;
  }, [highlight, text, language, plain]);

  const gutter = `${String(plain.length).length + 1}ch`;
  return (
    <ReviewLines
      area={area}
      count={plain.length}
      jump={jump}
      className="flex-1"
      renderRow={(index, fixed) => {
        const number = index + 1;
        const target = number === line || overlaps(review.active, "source", number);
        return (
          <div className={cn("flex border-l-2 border-transparent", target && "border-info bg-info/15")}>
            {number <= lastLine ? <ReviewGutter review={review} side="source" line={number} width={gutter} /> : (
              <span style={{ width: gutter }} className="box-content shrink-0 select-none px-2 text-end text-muted-foreground/60">{number}</span>
            )}
            <ReviewCode text={plain[index] ?? ""} html={html?.[index]} highlight={highlight} language={language} fixed={fixed} />
          </div>
        );
      }}
    />
  );
}

function WorkspaceText({ result, cwd, path, line, language, mode, toSource }: {
  result: WorkspaceFileResult & { content: Extract<WorkspaceFileResult["content"], { kind: "text" }> };
  cwd: string; path: string; line?: number; language?: string; mode: "preview" | "source"; toSource: () => void;
}) {
  const t = useT();
  const { content, review: info } = result;
  const review = useReview({ cwd, path, snapshot: info?.snapshot ?? "", notes: info?.notes ?? [] });
  const [noteJump, setNoteJump] = useState<{ index: number; request: number }>();
  const [page, setPage] = useState(0);
  const markdownArea = useRef<HTMLDivElement>(null);
  const lineJump = useMemo(() => line ? { index: line - 1, request: 0 } : undefined, [line]);
  useEffect(() => { setNoteJump(undefined); }, [line]);
  const markdown = mode === "preview" && content.language === "markdown";

  function selectRenderedLines() {
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || !selection.toString().trim()) return;
    const block = (node: Node | null) => {
      const element = node instanceof Element ? node : node?.parentElement;
      const found = element?.closest<HTMLElement>("[data-review-start]");
      return found && markdownArea.current?.contains(found) ? found : null;
    };
    const a = block(selection.anchorNode);
    const b = block(selection.focusNode);
    if (!a || !b) return;
    const startLine = Math.min(Number(a.dataset.reviewStart), Number(b.dataset.reviewStart));
    const endLine = Math.max(Number(a.dataset.reviewEnd), Number(b.dataset.reviewEnd));
    review.edit({ side: "source", startLine, endLine }, b);
  }

  return (
    <>
      <ReviewControls review={review} onJump={(note) => {
        toSource();
        setNoteJump((previous) => ({ index: note.startLine - 1, request: (previous?.request ?? 0) + 1 }));
      }} />
      {markdown ? (
        <div ref={markdownArea} className="min-h-0 flex-1 overflow-auto px-5 py-4 text-sm leading-relaxed" onMouseUp={selectRenderedLines}>
          <Markdown text={content.text} review={{
            page,
            size: MARKDOWN_PAGE,
            wrap: (block, start, end, key) => {
              if (!info || !start || end > info.lastLine) return <div key={key}>{block}</div>;
              const active = overlaps(review.active, "source", start, end);
              const marked = review.saved.some((note) => note.snapshot === review.snapshot && overlaps(note, "source", start, end));
              return (
                <div key={key} data-review-start={start} data-review-end={end}
                  className={cn("group/markdown-block relative rounded-sm border-s-2 border-transparent ps-2", active && "border-info bg-info/15", marked && !active && "border-info/60")}>
                  <Button
                    variant="ghost" size="icon-xs"
                    className={cn("absolute end-0 top-0 z-1 opacity-0 group-hover/markdown-block:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100", marked && "opacity-100")}
                    aria-label={t("review.add") + " · " + t("review.lines", { lines: start === end ? String(start) : `${start}–${end}` })}
                    onClick={(event) => review.edit({ side: "source", startLine: start, endLine: end }, event.currentTarget)}
                  >
                    <MessageSquareIcon />
                  </Button>
                  <div className="pe-5">{block}</div>
                </div>
              );
            },
            footer: (total) => {
              const pages = Math.ceil(total / MARKDOWN_PAGE);
              if (pages < 2) return null;
              const go = (next: number) => { setPage(next); markdownArea.current?.scrollTo(0, 0); };
              return (
                <div className="mt-4 flex items-center justify-between gap-2 border-t pt-2 text-xs text-muted-foreground">
                  <Button variant="ghost" size="xs" disabled={page === 0} onClick={() => go(page - 1)}>{t("files.previous")}</Button>
                  <span>{page + 1} / {pages}</span>
                  <Button variant="ghost" size="xs" disabled={page + 1 >= pages} onClick={() => go(page + 1)}>{t("files.next")}</Button>
                </div>
              );
            },
          }} />
        </div>
      ) : (
        <SourceView text={content.text} language={language} line={noteJump ? noteJump.index + 1 : line}
          jump={noteJump ?? lineJump} area={review.area} lastLine={info?.lastLine ?? 0} review={review} />
      )}
      {content.truncated ? (
        <p className="shrink-0 border-t bg-background/95 px-4 py-1.5 text-xs text-muted-foreground">{t("preview.truncated")}</p>
      ) : null}
    </>
  );
}

/** Read-only preview of one workspace file: source with line numbers, rendered Markdown or an image. */
export function PreviewPanel({ cwd, path, line, onBack }: { cwd: string; path: string; line?: number; onBack?: () => void }) {
  const t = useT();
  const drag = useWindowDragProps();
  const chromeClass = useHeaderChromeClass("drawer");
  const local = useIsLocalDesktop();
  const [state, setState] = useState<LoadState>({ loading: true });
  const [attempt, setAttempt] = useState(0);
  const [mode, setMode] = useState<"preview" | "source">("preview");

  useEffect(() => {
    let cancelled = false;
    setState({ loading: true });
    client()
      .request("workspace.readFile", { cwd, path })
      .then((result) => !cancelled && setState({ loading: false, result, error: null }))
      .catch((error: unknown) => !cancelled && setState({ loading: false, result: null, error: errorMessage(error) }));
    return () => {
      cancelled = true;
    };
  }, [cwd, path, attempt]);

  const result = state.loading ? null : state.result;
  const content = result?.content;
  const isMarkdown = content?.kind === "text" && content.language === "markdown";
  const name = basename(path) || path;
  const copyPath = () => void copyText(result?.resolvedPath ?? path).then((ok) => ok && toast.success(t("common.copied")));
  const language = content?.kind === "text" ? (content.language ?? path.split(".").at(-1)) : undefined;
  const wideAction = onBack ? "@max-[420px]:hidden" : undefined;

  useEffect(() => {
    if (isMarkdown && line) setMode("source");
  }, [isMarkdown, line]);

  return (
    <>
      <div {...drag} className={cn("flex h-(--workspace-topbar-height) shrink-0 items-center gap-2 border-b ps-4 pe-2", chromeClass)}>
        {onBack ? (
          <Tip label={t("files.back")}>
            <Button size="icon-sm" variant="ghost" aria-label={t("files.back")} onClick={onBack}><ArrowLeftIcon /></Button>
          </Tip>
        ) : <FileIcon className="size-4 shrink-0 text-muted-foreground" />}
        <span className="min-w-0 truncate text-sm font-medium" title={result?.resolvedPath ?? path}>
          {name}
        </span>
        {result ? <span className={cn("shrink-0 rounded-md bg-muted px-1.5 py-0.5 text-2xs tabular-nums text-muted-foreground max-sm:hidden", wideAction)}>{formatBytes(result.sizeBytes)}</span> : null}
        <span className="flex-1" />
        {isMarkdown ? (
          <Segmented
            value={mode}
            onChange={setMode}
            label={t("preview.mode")}
            className="shrink-0 [&>button]:h-6 [&>button]:px-2"
            options={[
              { value: "preview", label: t("preview.rendered") },
              { value: "source", label: t("preview.source") },
            ]}
          />
        ) : null}
        {local ? (
          <Tip label={t("open.reveal")}>
            <Button size="icon-sm" variant="ghost" className={wideAction} aria-label={t("open.reveal")} onClick={() => void actions.openExternal(cwd, "folder", path)}>
              <FolderOpenIcon />
            </Button>
          </Tip>
        ) : null}
        {local && !EXECUTABLE.test(path) ? (
          <Tip label={t("open.editor")}>
            <Button size="icon-sm" variant="ghost" className={wideAction} aria-label={t("open.editor")} onClick={() => void actions.openExternal(cwd, "editor", path, line)}>
              <CodeIcon />
            </Button>
          </Tip>
        ) : null}
        <Tip label={t("open.copyFilePath")}>
          <Button size="icon-sm" variant="ghost" aria-label={t("open.copyFilePath")} onClick={copyPath}>
            <CopyIcon />
          </Button>
        </Tip>
        <Tip label={t("common.close")}>
          <Button size="icon-sm" variant="ghost" aria-label={t("common.close")} onClick={actions.closeDrawer}>
            <XIcon />
          </Button>
        </Tip>
      </div>
      <div className={cn("min-h-0 flex-1", content?.kind === "text" ? "flex flex-col" : "overflow-auto")}>
        {state.loading ? (
          <div className="flex justify-center py-10">
            <Spinner className="text-muted-foreground" />
          </div>
        ) : state.error !== null ? (
          <div className="flex flex-col items-center gap-3 px-6 py-10 text-center">
            <p className="text-sm text-muted-foreground">{t("preview.loadFailed")}</p>
            <p className="max-w-full break-words text-xs text-destructive-foreground">{state.error}</p>
            <Button size="xs" variant="outline" onClick={() => setAttempt((n) => n + 1)}>
              <RefreshCwIcon />
              {t("common.retry")}
            </Button>
          </div>
        ) : result && content?.kind === "text" ? (
          <WorkspaceText key={content.kind + (result.review?.snapshot ?? "")} result={{ ...result, content }} cwd={cwd} path={path}
            line={line} language={language} mode={isMarkdown ? mode : "source"} toSource={() => setMode("source")} />
        ) : content?.kind === "image" ? (
          <div className="flex min-h-full items-center justify-center p-4">
            <img
              src={`data:${content.mimeType};base64,${content.base64}`}
              alt={path}
              className="max-h-[75vh] max-w-full rounded-lg border object-contain"
            />
          </div>
        ) : content?.kind === "unsupported" ? (
          <div className="flex min-h-full items-center justify-center p-6">
            <div className="max-w-sm rounded-xl border bg-muted/40 px-4 py-6 text-center text-sm text-muted-foreground">{content.reason}</div>
          </div>
        ) : null}
      </div>
    </>
  );
}
