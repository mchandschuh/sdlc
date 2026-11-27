import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolveRepositoryRoot } from './repository-root.js';

const execFileAsync = promisify(execFile);

export const HOOK_PRECOMMIT_TEST_CASE_SCHEMA = 'https://schemas.handschuh.dev/sdlc/cli-hook-precommit-test-case/v1';

/** The empty tree object, used as the comparison base when HEAD is unborn. */
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const MARKER_PREFIX = /^[ \t]*\/\/[ \t]*SDLC-TEST-CASE:/u;
const MARKER = /^[ \t]*\/\/[ \t]*SDLC-TEST-CASE:[ \t]+([A-Z]{1,10}-[0-9]+-[0-9]{8}_TC-[A-Z0-9]+(?:-[A-Z0-9]+)*)[ \t]*$/u;
/** Git's own binary heuristic: a NUL byte within the first 8000 bytes. */
const BINARY_PROBE_BYTES = 8000;
const SYMLINK_MODE = '120000';
const GITLINK_MODE = '160000';

export interface MarkerInstance {
  readonly testCaseId: string;
  readonly path: string;
  readonly line: number;
}

export interface ModifiedMarkerInstance extends MarkerInstance {
  readonly previousPath: string;
  readonly previousLine: number;
}

export interface MalformedMarker {
  readonly path: string;
  readonly line: number;
  readonly text: string;
}

export type SkipReason = 'binary' | 'symlink' | 'submodule' | 'unmerged';

export interface SkippedEntry {
  readonly path: string;
  readonly reason: SkipReason;
}

export interface StagedTestCaseMarkerReport {
  readonly schema: typeof HOOK_PRECOMMIT_TEST_CASE_SCHEMA;
  readonly repositoryRoot: string;
  readonly baseCommit: string | null;
  readonly added: readonly MarkerInstance[];
  readonly modified: readonly ModifiedMarkerInstance[];
  readonly deleted: readonly MarkerInstance[];
  readonly malformed: readonly MalformedMarker[];
  readonly skipped: readonly SkippedEntry[];
}

interface MarkerOccurrence {
  readonly testCaseId: string;
  readonly line: number;
}

interface ScannedBlob {
  readonly markers: readonly MarkerOccurrence[];
  readonly malformed: readonly MalformedMarker[];
}

interface StagedEntry {
  readonly status: string;
  readonly oldMode: string;
  readonly newMode: string;
  readonly oldBlob: string | null;
  readonly newBlob: string | null;
  readonly oldPath: string | null;
  readonly newPath: string | null;
}

async function git(repositoryRoot: string, args: readonly string[]): Promise<string> {
  const result = await execFileAsync('git', ['-C', repositoryRoot, ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  return result.stdout;
}

async function gitBlob(repositoryRoot: string, blob: string): Promise<Buffer> {
  const result = await execFileAsync('git', ['-C', repositoryRoot, 'cat-file', 'blob', blob], { encoding: 'buffer', maxBuffer: 256 * 1024 * 1024 });
  return result.stdout;
}

async function baseCommit(repositoryRoot: string): Promise<string | null> {
  try {
    return (await git(repositoryRoot, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'])).trim() || null;
  } catch {
    return null;
  }
}

const ZERO_OBJECT = /^0+$/u;

/** Parse `git diff-index --raw -z` output into staged entries. */
function parseRawDiff(output: string): StagedEntry[] {
  const fields = output.split('\0');
  const entries: StagedEntry[] = [];
  for (let index = 0; index < fields.length; index += 1) {
    const header = fields[index];
    if (!header) continue;
    const [oldMode, newMode, oldBlob, newBlob, status] = header.replace(/^:/u, '').split(' ');
    if (!oldMode || !newMode || !oldBlob || !newBlob || !status) throw new Error(`Unexpected git diff-index entry: ${header}`);
    const kind = status.charAt(0);
    const firstPath = fields[index + 1] ?? '';
    const pairedPath = kind === 'R' || kind === 'C';
    const secondPath = pairedPath ? fields[index + 2] ?? '' : firstPath;
    index += pairedPath ? 2 : 1;
    entries.push({
      status: kind,
      oldMode,
      newMode,
      oldBlob: ZERO_OBJECT.test(oldBlob) ? null : oldBlob,
      newBlob: ZERO_OBJECT.test(newBlob) ? null : newBlob,
      oldPath: kind === 'A' ? null : firstPath,
      newPath: kind === 'D' ? null : secondPath,
    });
  }
  return entries;
}

function isBinary(content: Buffer): boolean {
  return content.subarray(0, BINARY_PROBE_BYTES).includes(0);
}

const MARKDOWN_PATH = /\.(?:md|markdown)$/iu;
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/u;

/** True for Markdown files, whose fenced code blocks hold documentation examples rather than trace markers. */
export function isMarkdownPath(path: string): boolean {
  return MARKDOWN_PATH.test(path);
}

/**
 * Line indexes inside fenced code blocks of a Markdown document: a fence opens with up to three spaces and
 * three or more backticks or tildes, and closes with the same character repeated at least as often and nothing
 * else on the line. An unterminated fence runs to the end of the document. The fence lines themselves count.
 */
function fencedLines(lines: readonly string[]): Set<number> {
  const fenced = new Set<number>();
  let open: { readonly char: string; readonly length: number } | undefined;
  for (let index = 0; index < lines.length; index += 1) {
    const text = (lines[index] ?? '').replace(/\r$/u, '');
    if (open) {
      fenced.add(index);
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/u.exec(text);
      if (close?.[1] && close[1].charAt(0) === open.char && close[1].length >= open.length) open = undefined;
      continue;
    }
    const opening = FENCE_OPEN.exec(text);
    if (opening?.[1] && !(opening[1].charAt(0) === '`' && text.slice(text.indexOf(opening[1]) + opening[1].length).includes('`'))) {
      open = { char: opening[1].charAt(0), length: opening[1].length };
      fenced.add(index);
    }
  }
  return fenced;
}

/**
 * Find well-formed and malformed markers in one blob's text. In Markdown files (`.md`, `.markdown`), lines inside
 * fenced code blocks are documentation examples and are not markers.
 */
export function scanMarkers(path: string, content: string): ScannedBlob {
  const markers: MarkerOccurrence[] = [];
  const malformed: MalformedMarker[] = [];
  const lines = content.split('\n');
  const exempt = isMarkdownPath(path) ? fencedLines(lines) : new Set<number>();
  for (let index = 0; index < lines.length; index += 1) {
    if (exempt.has(index)) continue;
    const text = (lines[index] ?? '').replace(/\r$/u, '');
    if (!MARKER_PREFIX.test(text)) continue;
    const match = MARKER.exec(text);
    if (match?.[1]) markers.push({ testCaseId: match[1], line: index + 1 });
    else malformed.push({ path, line: index + 1, text });
  }
  return { markers, malformed };
}

function groupById(markers: readonly MarkerOccurrence[]): Map<string, MarkerOccurrence[]> {
  const groups = new Map<string, MarkerOccurrence[]>();
  for (const marker of markers) groups.set(marker.testCaseId, [...(groups.get(marker.testCaseId) ?? []), marker]);
  return groups;
}

/**
 * Malformed lines the staged blob introduces: for each distinct malformed text, only the occurrences beyond the
 * count already present in the previous blob, so untouched malformed lines in a changed file are not reported.
 */
function introducedMalformed(before: readonly MalformedMarker[], after: readonly MalformedMarker[]): MalformedMarker[] {
  const previous = new Map<string, number>();
  for (const entry of before) previous.set(entry.text, (previous.get(entry.text) ?? 0) + 1);
  const seen = new Map<string, number>();
  const introduced: MalformedMarker[] = [];
  for (const entry of after) {
    const count = (seen.get(entry.text) ?? 0) + 1;
    seen.set(entry.text, count);
    if (count > (previous.get(entry.text) ?? 0)) introduced.push(entry);
  }
  return introduced;
}

function skipReason(entry: StagedEntry): SkipReason | undefined {
  if (entry.status === 'U') return 'unmerged';
  if (entry.oldMode === GITLINK_MODE || entry.newMode === GITLINK_MODE) return 'submodule';
  if (entry.oldMode === SYMLINK_MODE || entry.newMode === SYMLINK_MODE) return 'symlink';
  return undefined;
}

function compareLocations(left: { path: string; line: number; testCaseId?: string }, right: { path: string; line: number; testCaseId?: string }): number {
  if (left.path !== right.path) return left.path < right.path ? -1 : 1;
  if (left.line !== right.line) return left.line - right.line;
  const leftId = left.testCaseId ?? '';
  const rightId = right.testCaseId ?? '';
  return leftId < rightId ? -1 : leftId > rightId ? 1 : 0;
}

/**
 * Classify the `// SDLC-TEST-CASE: <id>` trace markers changed by the staged index of the repository that
 * contains `startingPath`, comparing HEAD (or the empty tree when HEAD is unborn) with the index. Read-only.
 */
export async function stagedTestCaseMarkers(startingPath: string = process.cwd()): Promise<StagedTestCaseMarkerReport> {
  const { repositoryRoot } = await resolveRepositoryRoot({ startingPath });
  const base = await baseCommit(repositoryRoot);
  const raw = await git(repositoryRoot, ['diff-index', '--cached', '--raw', '-z', '-M', '--no-color', base ?? EMPTY_TREE]);
  const added: MarkerInstance[] = [];
  const modified: ModifiedMarkerInstance[] = [];
  const deleted: MarkerInstance[] = [];
  const malformed: MalformedMarker[] = [];
  const skipped: SkippedEntry[] = [];

  for (const entry of parseRawDiff(raw)) {
    const displayPath = entry.newPath ?? entry.oldPath ?? '';
    const reason = skipReason(entry);
    if (reason) {
      skipped.push({ path: displayPath, reason });
      continue;
    }
    const oldContent = entry.oldBlob ? await gitBlob(repositoryRoot, entry.oldBlob) : Buffer.alloc(0);
    const newContent = entry.newBlob ? await gitBlob(repositoryRoot, entry.newBlob) : Buffer.alloc(0);
    if (isBinary(oldContent) || isBinary(newContent)) {
      skipped.push({ path: displayPath, reason: 'binary' });
      continue;
    }
    const before = entry.oldPath ? scanMarkers(entry.oldPath, oldContent.toString('utf8')) : { markers: [], malformed: [] };
    const after = entry.newPath ? scanMarkers(entry.newPath, newContent.toString('utf8')) : { markers: [], malformed: [] };
    malformed.push(...introducedMalformed(before.malformed, after.malformed));
    const changed = entry.oldBlob !== entry.newBlob || entry.oldPath !== entry.newPath;
    const beforeById = groupById(before.markers);
    const afterById = groupById(after.markers);
    for (const id of new Set([...beforeById.keys(), ...afterById.keys()])) {
      const previous = beforeById.get(id) ?? [];
      const current = afterById.get(id) ?? [];
      const paired = Math.min(previous.length, current.length);
      for (let index = 0; index < paired; index += 1) {
        if (!changed) continue;
        modified.push({
          testCaseId: id,
          path: entry.newPath!,
          line: current[index]!.line,
          previousPath: entry.oldPath!,
          previousLine: previous[index]!.line,
        });
      }
      for (const occurrence of current.slice(paired)) added.push({ testCaseId: id, path: entry.newPath!, line: occurrence.line });
      for (const occurrence of previous.slice(paired)) deleted.push({ testCaseId: id, path: entry.oldPath!, line: occurrence.line });
    }
  }

  return {
    schema: HOOK_PRECOMMIT_TEST_CASE_SCHEMA,
    repositoryRoot,
    baseCommit: base,
    added: added.sort(compareLocations),
    modified: modified.sort(compareLocations),
    deleted: deleted.sort(compareLocations),
    malformed: malformed.sort(compareLocations),
    skipped: skipped.sort((left, right) => compareLocations({ ...left, line: 0 }, { ...right, line: 0 })),
  };
}

/** Render the report as text: one line per entry, or a fixed message when there are none. */
export function formatStagedTestCaseMarkers(report: Pick<StagedTestCaseMarkerReport, 'added' | 'modified' | 'deleted' | 'malformed' | 'skipped'>): string[] {
  const lines = [
    ...report.added.map((entry) => `added ${entry.testCaseId} ${entry.path}:${entry.line}`),
    ...report.modified.map((entry) => `modified ${entry.testCaseId} ${entry.path}:${entry.line} (was ${entry.previousPath}:${entry.previousLine})`),
    ...report.deleted.map((entry) => `deleted ${entry.testCaseId} ${entry.path}:${entry.line}`),
    ...report.malformed.map((entry) => `malformed ${entry.path}:${entry.line} ${entry.text.trim()}`),
    ...report.skipped.map((entry) => `skipped ${entry.path} (${entry.reason})`),
  ];
  return lines.length === 0 ? ['No staged test-case marker changes.'] : lines;
}
