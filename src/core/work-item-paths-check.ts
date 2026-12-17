import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import YAML from 'yaml';
import { DiscoveryError } from './discovery.js';

export const WORK_ITEM_PATHS_CHECK_SCHEMA = 'https://schemas.handschuh.dev/sdlc/cli-work-item-paths-check/v1' as const;

/**
 * The matching of `scopeRequestCheck` (the code behind `STATE scope-check`), from .claude/scripts/sdlc-dispatch-preview.mjs
 * of the sdlc checkout this module belongs to, from src/core/ or dist/core/. There is one implementation of what an
 * ownedPaths entry covers and of what a forbiddenFileWrites entry overlaps, and this command calls it.
 * `require` of an ES module is synchronous; it is loaded on first use.
 */
const MATCHING_PATH = '../../.claude/scripts/sdlc-dispatch-preview.mjs';

interface Matching {
  readonly collectOwnedPaths: (value: unknown, found: Set<string>) => void;
  readonly normalizePath: (path: string) => string;
  readonly ownedPathCovers: (entry: string, path: string) => boolean;
  readonly pathsOverlap: (left: string, right: string) => boolean;
}

let matching: Matching | undefined;

function shared(): Matching {
  matching ??= createRequire(import.meta.url)(MATCHING_PATH) as Matching;
  return matching;
}

const WORK_ITEM_ID = /^[A-Z]{1,10}-[0-9]+$/u;
const WORK_ITEMS = '.docs/work-items';
const TASK_FILE = /\.(?:ya?ml|json)$/u;

export type PathChange = 'added' | 'modified' | 'deleted' | 'type-changed' | 'renamed-from' | 'renamed-to';

export interface ForbiddenHit {
  readonly nonGoal: string;
  readonly entry: string;
}

export interface PathGrant {
  readonly commit: string;
  readonly task: string;
}

export interface CheckedPath {
  readonly path: string;
  readonly change: PathChange;
  readonly owners: readonly string[];
  readonly lifecycle: boolean;
  readonly forbidden: readonly ForbiddenHit[];
  readonly granted: PathGrant | null;
}

export interface PathsFinding {
  readonly path: string;
  readonly kind: 'not-owned' | 'forbidden';
  readonly tasks: readonly string[];
  readonly nonGoal: string | null;
  readonly entry: string | null;
}

export interface WorkItemPathsCheckReport {
  readonly schema: typeof WORK_ITEM_PATHS_CHECK_SCHEMA;
  readonly workItemId: string;
  readonly primaryBranch: string;
  readonly contextBranch: string;
  readonly mergeBase: string;
  readonly paths: readonly CheckedPath[];
  readonly findings: readonly PathsFinding[];
  readonly valid: boolean;
}

type Json = Record<string, unknown>;

function objectValue(value: unknown): Json | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Json : undefined;
}

/** Runs a read-only Git command; undefined when it fails. */
function git(root: string, args: readonly string[], options: { readonly raw?: boolean } = {}): string | undefined {
  try {
    const output = execFileSync('git', ['-C', root, ...args], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1024 * 1024 * 1024,
    });
    return options.raw === true ? output : output.trim();
  } catch {
    return undefined;
  }
}

function show(root: string, ref: string, path: string): string | undefined {
  return git(root, ['show', `${ref}:${path}`], { raw: true });
}

function branchExists(root: string, branch: string): boolean {
  return git(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`]) !== undefined;
}

interface TaskRecord {
  readonly taskUid: string;
  readonly ownedPaths: readonly string[];
}

/** The task records of the work item at `ref`, with the ownedPaths each one holds (read by the shared function). */
function taskRecords(root: string, ref: string, workItemId: string): TaskRecord[] {
  const directory = `${WORK_ITEMS}/${workItemId}/steps`;
  const names = (git(root, ['ls-tree', '--name-only', '-z', `${ref}:${directory}`], { raw: true }) ?? '')
    .split('\0').filter((name) => name.length > 0 && TASK_FILE.test(name)).sort();
  const records: TaskRecord[] = [];
  for (const name of names) {
    const text = show(root, ref, `${directory}/${name}`);
    if (text === undefined) continue;
    let envelope: unknown;
    try {
      envelope = YAML.parse(text);
    } catch {
      continue;
    }
    const taskUid = objectValue(envelope)?.taskUid;
    if (typeof taskUid !== 'string') continue;
    const owned = new Set<string>();
    shared().collectOwnedPaths(envelope, owned);
    records.push({ taskUid, ownedPaths: [...owned] });
  }
  return records;
}

interface Approval {
  readonly commit: string;
  readonly task: string;
  readonly message: string;
  /** The ownedPaths entries the commit added to the record of its task. */
  readonly added: readonly string[];
}

/**
 * The scope approval commits of the context branch, `<ID>: scope: extend ownedPaths of <taskUid>` for a task of
 * the work item, oldest first, each with the ownedPaths entries that its task record has and its parent's lacks.
 */
function approvalCommits(root: string, mergeBase: string, ref: string, workItemId: string, known: ReadonlySet<string>): Approval[] {
  const log = git(root, ['log', '--reverse', '--format=%H%x00%s%x00%B%x01', `${mergeBase}..${ref}`], { raw: true }) ?? '';
  const prefix = `${workItemId}: scope: extend ownedPaths of `;
  const approvals: Approval[] = [];
  for (const chunk of log.split('\x01')) {
    const [rawCommit, subject, ...rest] = chunk.replace(/^\n/u, '').split('\0');
    const commit = rawCommit?.trim();
    if (!commit || subject === undefined || !subject.startsWith(prefix)) continue;
    const task = subject.slice(prefix.length);
    const message = rest.join('\0');
    const atCommit = taskRecords(root, commit, workItemId);
    const current = atCommit.find((record) => record.taskUid === task);
    if (task.length === 0 || (!known.has(task) && !current)) continue;
    const parent = git(root, ['rev-parse', '--verify', '--quiet', `${commit}^`]);
    const before = parent ? taskRecords(root, parent, workItemId).find((record) => record.taskUid === task)?.ownedPaths ?? [] : [];
    approvals.push({ commit, task, message, added: (current?.ownedPaths ?? []).filter((entry) => !before.includes(entry)) });
  }
  return approvals;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

/** Whether `message` names `text` as a whole path, not as part of a longer path or word. */
function namesPath(message: string, text: string): boolean {
  if (text.length === 0) return false;
  return new RegExp(`(?<![\\w./@-])${escapeRegExp(text)}(?![\\w/-]|\\.\\w)`, 'u').test(message);
}

interface ChangedPath {
  readonly path: string;
  readonly change: PathChange;
}

function changedPaths(root: string, primary: string, ref: string): ChangedPath[] | undefined {
  const output = git(root, ['diff', '--name-status', '-z', '-M', '--no-ext-diff', `refs/heads/${primary}...${ref}`], { raw: true });
  if (output === undefined) return undefined;
  const fields = output.split('\0');
  const changed: ChangedPath[] = [];
  for (let index = 0; index < fields.length;) {
    const status = fields[index++];
    if (!status) continue;
    const letter = status[0];
    if (letter === 'R' || letter === 'C') {
      const from = fields[index++] ?? '';
      const to = fields[index++] ?? '';
      if (letter === 'R') changed.push({ path: from, change: 'renamed-from' });
      changed.push({ path: to, change: letter === 'R' ? 'renamed-to' : 'added' });
      continue;
    }
    const path = fields[index++] ?? '';
    const change: PathChange = letter === 'A' ? 'added' : letter === 'D' ? 'deleted' : letter === 'T' ? 'type-changed' : 'modified';
    changed.push({ path, change });
  }
  return changed;
}

function primaryBranch(root: string): string | undefined {
  for (const name of ['master', 'main']) if (branchExists(root, name)) return name;
  return undefined;
}

/**
 * Compares the paths that the context branch of `workItemId` changes against its boundary. Reads committed Git objects
 * with read-only Git commands only, never the working tree, the index or the checked-out branch, and writes nothing.
 * Throws a DiscoveryError, with one line, when the work item cannot be checked.
 */
export function reportWorkItemPathsCheck(repositoryRoot: string, workItemId: string): WorkItemPathsCheckReport {
  if (!WORK_ITEM_ID.test(workItemId)) throw new DiscoveryError(`Invalid work-item ID: ${workItemId}`);
  const primary = primaryBranch(repositoryRoot);
  if (!primary) throw new DiscoveryError('Cannot check paths: the repository has neither a master nor a main branch.');
  const primaryRef = `refs/heads/${primary}`;
  const recordPath = `${WORK_ITEMS}/${workItemId}/work-item.json`;
  const text = show(repositoryRoot, primaryRef, recordPath);
  if (text === undefined) {
    const request = show(repositoryRoot, primaryRef, `${WORK_ITEMS}/${workItemId}/work-item-request.md`) !== undefined;
    throw new DiscoveryError(request
      ? `Cannot check paths of ${workItemId}: ${recordPath} does not exist on ${primary}, so the work item is request-only (written).`
      : `Cannot check paths of ${workItemId}: ${recordPath} does not exist on ${primary}, so the work item is missing.`);
  }
  let record: Json | undefined;
  try {
    record = objectValue(JSON.parse(text));
  } catch {
    record = undefined;
  }
  if (!record) throw new DiscoveryError(`Cannot check paths of ${workItemId}: ${recordPath} on ${primary} is not a JSON object.`);
  const branch = objectValue(objectValue(record.context)?.branch)?.name;
  if (typeof branch !== 'string' || branch.length === 0) throw new DiscoveryError(`Cannot check paths of ${workItemId}: its work-item.json names no context branch.`);
  if (!branchExists(repositoryRoot, branch)) throw new DiscoveryError(`Cannot check paths of ${workItemId}: its context branch ${branch} does not exist.`);
  const ref = `refs/heads/${branch}`;
  const mergeBase = git(repositoryRoot, ['merge-base', primaryRef, ref]);
  if (!mergeBase) throw new DiscoveryError(`Cannot check paths of ${workItemId}: ${primary} and ${branch} have no merge base.`);
  const baseText = show(repositoryRoot, mergeBase, recordPath);
  let baseRecord: Json | undefined;
  try {
    baseRecord = baseText === undefined ? undefined : objectValue(JSON.parse(baseText));
  } catch {
    baseRecord = undefined;
  }
  if (!baseRecord) throw new DiscoveryError(`Cannot check paths of ${workItemId}: ${recordPath} at the merge base of ${primary} and ${branch} is missing or is not a JSON object.`);
  const changed = changedPaths(repositoryRoot, primary, ref);
  if (!changed) throw new DiscoveryError(`Cannot check paths of ${workItemId}: git could not list the changes of ${branch} against ${primary}.`);

  const { normalizePath, ownedPathCovers, pathsOverlap } = shared();
  const tasks = taskRecords(repositoryRoot, mergeBase, workItemId);
  const approvals = approvalCommits(repositoryRoot, mergeBase, ref, workItemId, new Set(tasks.map((task) => task.taskUid)));
  const forbiddenEntries = (Array.isArray(baseRecord.nonGoals) ? baseRecord.nonGoals : []).flatMap((goal) => {
    const nonGoal = objectValue(goal);
    const writes = Array.isArray(nonGoal?.forbiddenFileWrites) ? nonGoal.forbiddenFileWrites : [];
    return writes.map((entry) => ({ nonGoal: String(nonGoal?.name ?? ''), entry: String(entry) }));
  });
  const lifecyclePrefix = `${WORK_ITEMS}/${workItemId}/steps/`;

  const paths: CheckedPath[] = [];
  const findings: PathsFinding[] = [];
  for (const { path, change } of changed) {
    const normalized = normalizePath(path);
    const owners = new Set<string>();
    for (const task of tasks) if (task.ownedPaths.some((entry) => ownedPathCovers(entry, normalized))) owners.add(task.taskUid);
    for (const approval of approvals) if (approval.added.some((entry) => ownedPathCovers(normalizePath(entry), normalized))) owners.add(approval.task);
    const forbidden: ForbiddenHit[] = [];
    for (const { nonGoal, entry } of forbiddenEntries) {
      if (pathsOverlap(normalized, normalizePath(entry)) && !forbidden.some((hit) => hit.nonGoal === nonGoal && hit.entry === entry)) forbidden.push({ nonGoal, entry });
    }
    // A grant: one approval commit added exactly this path and its message names the path and every entry that holds it.
    const grant = forbidden.length === 0 ? undefined : approvals.find((approval) => approval.added.some((entry) => normalizePath(entry) === normalized)
      && namesPath(approval.message, normalized) && forbidden.every((hit) => namesPath(approval.message, hit.entry) || namesPath(approval.message, normalizePath(hit.entry))));
    const lifecycle = path === recordPath || path.startsWith(lifecyclePrefix);
    const sortedOwners = [...owners].sort();
    paths.push({ path, change, owners: sortedOwners, lifecycle, forbidden, granted: grant ? { commit: grant.commit, task: grant.task } : null });
    if (lifecycle) continue;
    if (sortedOwners.length === 0) findings.push({ path, kind: 'not-owned', tasks: [], nonGoal: null, entry: null });
    if (!grant) for (const hit of forbidden) findings.push({ path, kind: 'forbidden', tasks: sortedOwners, nonGoal: hit.nonGoal, entry: hit.entry });
  }
  return {
    schema: WORK_ITEM_PATHS_CHECK_SCHEMA, workItemId, primaryBranch: primary, contextBranch: branch, mergeBase, paths, findings, valid: findings.length === 0,
  };
}

/**
 * The text report: one line for each finding, each naming the path, its change and what is involved, and one line for each
 * path that has none (owned, a lifecycle file, or granted), in the order of the diff; then a summary line.
 */
export function formatWorkItemPathsCheck(report: WorkItemPathsCheckReport): string[] {
  const lines: string[] = [];
  for (const checked of report.paths) {
    const label = `${checked.path} (${checked.change})`;
    const own = report.findings.filter((finding) => finding.path === checked.path);
    if (own.length === 0) {
      if (checked.lifecycle) lines.push(`${label}: lifecycle file`);
      else {
        const grant = checked.granted ? `; granted by ${checked.granted.commit.slice(0, 12)} for ${checked.granted.task}` : '';
        lines.push(`${label}: owned by ${checked.owners.join(', ')}${grant}`);
      }
      continue;
    }
    for (const finding of own) {
      if (finding.kind === 'not-owned') {
        lines.push(`${label}: not inside the ownedPaths of any task of ${report.workItemId}`);
      } else {
        const owned = finding.tasks.length > 0 ? `owned by ${finding.tasks.join(', ')}` : 'owned by no task';
        lines.push(`${label}: inside the forbiddenFileWrites entry "${finding.entry}" of non-goal "${finding.nonGoal}" (${owned}; no scope approval commit granted exactly this path)`);
      }
    }
  }
  const count = report.paths.length;
  const noun = count === 1 ? 'path' : 'paths';
  lines.push(report.valid
    ? `${report.workItemId}: ${count} changed ${noun} on ${report.contextBranch} against ${report.primaryBranch}; every one is owned, a lifecycle file, or granted; no finding.`
    : `${report.workItemId}: ${count} changed ${noun} on ${report.contextBranch} against ${report.primaryBranch}; ${report.findings.length} ${report.findings.length === 1 ? 'finding' : 'findings'}.`);
  return lines;
}
