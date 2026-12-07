import type { GitBlameParams } from "~/api/bindings/GitBlameParams";
import type { GitBlameResult } from "~/api/bindings/GitBlameResult";
import type { GitCommitParams } from "~/api/bindings/GitCommitParams";
import type { GitCommitResult } from "~/api/bindings/GitCommitResult";
import type { GitCommitSummary } from "~/api/bindings/GitCommitSummary";
import type { GitGraphLine } from "~/api/bindings/GitGraphLine";
import type { GitGraphRow } from "~/api/bindings/GitGraphRow";
import type { GitLogParams } from "~/api/bindings/GitLogParams";
import type { GitLogResult } from "~/api/bindings/GitLogResult";
import { RpcFailure } from "~/api/protocol";

type MockCommit = GitCommitSummary & { files: GitCommitResult["files"] };

const AUTHORS = [["Ada Park", "ada@example.com"], ["Lin Wei", "lin@example.com"], ["Sam Ortiz", "sam@example.com"]] as const;
const SUBJECTS = [
  "Tidy the session list", "Release idle agents sooner", "Fix preview scrolling", "Add folder picker shortcuts",
  "Speed up history search", "Keep drafts across restarts", "Show rate limits", "Handle CRLF in diffs",
];
const PATHS = ["crates/verre-core/src/service.rs", "apps/web/src/App.tsx", "README.md", "apps/web/src/components/Shell.tsx"];

function id(n: number) {
  let hash = (n + 1) * 2654435761;
  let out = "";
  for (let part = 0; part < 5; part += 1) {
    hash = Math.imul(hash ^ (hash >>> 15), 2246822519) >>> 0;
    out += hash.toString(16).padStart(8, "0");
  }
  return out;
}

/** About 320 commits, newest first: a main line with a short feature branch merged every 24 commits. */
function build(): MockCommit[] {
  const chronological: MockCommit[] = [];
  const now = Math.floor(Date.now() / 1000);
  let main: string | null = null;
  let feature: string | null = null;
  const total = 320;
  for (let index = 0; index < total; index += 1) {
    const phase = index % 24;
    const commitId = id(index);
    let parents: string[];
    if (phase === 6) feature = main;
    if (phase >= 7 && phase <= 11 && phase % 2 === 1 && feature) {
      parents = [feature];
      feature = commitId;
    } else if (phase === 14 && feature && feature !== main) {
      parents = [main!, feature];
      main = commitId;
      feature = null;
    } else {
      parents = main ? [main] : [];
      main = commitId;
    }
    const [name, email] = AUTHORS[index % AUTHORS.length]!;
    const path = PATHS[index % PATHS.length]!;
    chronological.push({
      id: commitId, parents, subject: parents.length > 1 ? "Merge branch 'feat/preview'" : `${SUBJECTS[index % SUBJECTS.length]} (#${index + 1})`,
      authorName: name, authorEmail: email, authorTime: now - (total - index) * 5400, refs: [],
      files: [{ path, status: index === 0 ? "added" : "modified", additions: (index * 7) % 40 + 1, deletions: (index * 3) % 12, oldPath: null }],
    });
  }
  // Newest: 24 branches cut from the same commit and merged one by one, wider than the graph shows.
  const base = main!;
  const sides: string[] = [];
  for (let branch = 0; branch < 24; branch += 1) {
    const sideId = id(total + branch);
    sides.push(sideId);
    chronological.push({
      id: sideId, parents: [base], subject: `Try layout variant ${branch + 1}`, authorName: AUTHORS[branch % AUTHORS.length]![0],
      authorEmail: AUTHORS[branch % AUTHORS.length]![1], authorTime: 0, refs: [], files: [],
    });
  }
  for (const [branch, side] of sides.entries()) {
    const mergeId = id(total + 24 + branch);
    chronological.push({
      id: mergeId, parents: [main!, side], subject: `Merge layout variant ${branch + 1}`, authorName: AUTHORS[0][0],
      authorEmail: AUTHORS[0][1], authorTime: 0, refs: [], files: [],
    });
    main = mergeId;
  }
  chronological.forEach((commit, index) => { commit.authorTime = now - (chronological.length - index) * 5400; });
  const newest = chronological.reverse();
  newest[0]!.refs = [{ name: "main", kind: "branch", current: true }, { name: "origin/main", kind: "remote", current: false }];
  newest[30]!.refs = [{ name: "v0.5.16", kind: "tag", current: false }];
  return newest;
}

let cache: { commits: MockCommit[]; graph: GitGraphRow[]; index: Map<string, number> } | null = null;

function repository() {
  if (!cache) {
    const commits = build();
    cache = { commits, graph: layout(commits), index: new Map(commits.map((commit, row) => [commit.id, row])) };
  }
  return cache;
}

/** The core's lane layout: each lane waits for one commit, and a parent already waited for is joined. */
function layout(rows: { id: string; parents: string[] }[]): GitGraphRow[] {
  const waiting: ({ id: string; color: number } | null)[] = [];
  let nextColor = 0;
  const free = () => {
    const lane = waiting.indexOf(null);
    if (lane >= 0) return lane;
    waiting.push(null);
    return waiting.length - 1;
  };
  return rows.map(({ id: commitId, parents }) => {
    const before = waiting.slice();
    let lane = waiting.findIndex((entry) => entry?.id === commitId);
    let color: number;
    if (lane < 0) {
      lane = free();
      color = nextColor++;
    } else {
      color = waiting[lane]!.color;
    }
    waiting[lane] = null;
    const bottom = parents.map((parent, index) => {
      let target = waiting.findIndex((entry) => entry?.id === parent);
      if (target < 0) {
        target = index === 0 ? lane : free();
        waiting[target] = { id: parent, color: index === 0 ? color : nextColor++ };
      }
      return target;
    });
    const width = Math.max(waiting.length, lane + 1, before.length);
    while (waiting.length && waiting.at(-1) === null) waiting.pop();
    const lines: GitGraphLine[] = [];
    before.forEach((entry, index) => {
      if (!entry) return;
      const top = entry.id === commitId;
      lines.push({ part: top ? "top" : "through", from: index, to: top ? lane : index, color: entry.color });
    });
    for (const target of bottom) lines.push({ part: "bottom", from: lane, to: target, color: waiting[target]?.color ?? color });
    return { lane, color, width, lines };
  });
}

const summary = ({ files: _files, ...commit }: MockCommit): GitCommitSummary => commit;

export function mockGitLog(params: GitLogParams): GitLogResult {
  const { commits, graph } = repository();
  const count = Math.min(params.count, 500);
  if (params.path) {
    const touching = commits.filter((_, row) => row % 3 === 0);
    const rows = touching.slice(params.start, params.start + count).map((commit, offset) => ({
      ...summary(commit), path: params.start + offset > touching.length - 20 ? `src/old/${params.path!.split("/").at(-1)}` : undefined,
    }));
    return { snapshot: "mock", start: params.start, commits: rows, graph: [], loaded: touching.length, complete: true, truncated: false };
  }
  const end = Math.min(commits.length, params.start + count);
  const first = params.laneStart ?? 0;
  const last = first + Math.min(params.laneCount ?? 32, 64);
  const crosses = (line: GitGraphLine) => Math.max(line.from, line.to) >= first && Math.min(line.from, line.to) < last;
  return {
    snapshot: `mock-${params.scope ?? "head"}`, start: params.start,
    commits: commits.slice(params.start, end).map(summary),
    graph: graph.slice(params.start, end).map((row) => ({ ...row, lines: row.lines.filter(crosses) })),
    loaded: commits.length, complete: true, truncated: false,
  };
}

export function mockGitCommit(params: GitCommitParams): GitCommitResult {
  const { commits, index } = repository();
  const row = index.get(params.id);
  if (row === undefined) throw new RpcFailure("not_found", "No such commit");
  const commit = commits[row]!;
  const signature = { name: commit.authorName, email: commit.authorEmail, time: commit.authorTime, offsetMinutes: 0 };
  return {
    id: commit.id, parents: commit.parents, author: signature, committer: signature,
    message: `${commit.subject}\n\nKeeps the change small and covered by tests.\n`,
    refs: commit.refs, files: commit.files, filesTruncated: false,
  };
}

/** Blame for a mock file of `lineCount` lines: runs of lines from older commits, lines 3–5 not committed. */
export function mockGitBlame(params: GitBlameParams, lineCount: number, fileSnapshot?: string): GitBlameResult {
  const { commits } = repository();
  const first = Math.max(1, params.startLine);
  const last = Math.min(lineCount, params.endLine, first + 1999);
  const ranges: GitBlameResult["ranges"] = [];
  const used = new Map<string, GitCommitSummary>();
  for (let line = first; line <= last; line += 1) {
    const run = Math.floor((line - 1) / 4);
    const commit = line >= 3 && line <= 5 ? null : commits[(run * 7) % commits.length]!;
    if (commit) used.set(commit.id, summary(commit));
    const previous = ranges.at(-1);
    if (previous && previous.commit === (commit?.id) && previous.startLine + previous.lineCount === line) {
      previous.lineCount += 1;
      continue;
    }
    ranges.push(commit ? { startLine: line, lineCount: 1, commit: commit.id, sourceLine: line } : { startLine: line, lineCount: 1, sourceLine: line });
  }
  return { path: params.path, snapshot: "mock", fileSnapshot, lineCount, ranges, commits: [...used.values()] };
}
