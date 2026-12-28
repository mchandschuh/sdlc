/**
 * `sdlc release check` (WI-0216): the release version of the `master` tip by the release rule of
 * .docs/release-methodology.md, and its release gates R1 to R4. Everything here reads; nothing creates a commit or a
 * tag or changes a file, ref or index entry.
 */
import { execFileSync } from 'node:child_process';
import { DiscoveryError } from './discovery.js';
import { validateWorkItem, type WorkItemValidationOptions } from './work-item-validation.js';

export const RELEASE_CHECK_SCHEMA = 'https://schemas.handschuh.dev/sdlc/cli-release-check/v1' as const;

const PRIMARY = 'master';
const PRIMARY_REF = `refs/heads/${PRIMARY}`;
const SEMVER_TAG = /^\d+\.\d+\.\d+$/u;
const RECORD_PATH = /^\.docs\/work-items\/([A-Z]{1,10}-[0-9]+)\/work-item\.json$/u;
/** The impacts of `versionSuggestion.impact`, lowest first. */
const IMPACTS = ['revision', 'minor', 'major'] as const;

export type ReleaseImpact = (typeof IMPACTS)[number];
export type ReleaseGateId = 'R1' | 'R2' | 'R3' | 'R4';
export type ReleaseGateOutcome = 'passed' | 'failed' | 'not-checked';

/** The gates, in the order they are checked and reported. */
const GATE_NAMES: Readonly<Record<ReleaseGateId, string>> = {
  R1: 'Primary branch',
  R2: 'Something to release',
  R3: 'Records valid',
  R4: 'Name free and increasing',
};

export interface ReleaseGate {
  readonly id: ReleaseGateId;
  readonly outcome: ReleaseGateOutcome;
  /** Why the gate failed or was not checked; null when it passed. */
  readonly detail: string | null;
}

export interface CompletedWorkItem {
  readonly workItemId: string;
  /** Null when the record states no impact. */
  readonly impact: ReleaseImpact | null;
}

export interface ReleaseCheckReport {
  readonly schema: typeof RELEASE_CHECK_SCHEMA;
  readonly baseline: string;
  /** Null when the completed set has no impact. */
  readonly version: string | null;
  readonly workItems: readonly CompletedWorkItem[];
  readonly gates: readonly ReleaseGate[];
  readonly firstFailingGate: ReleaseGateId | null;
}

export interface ReleaseCheckContext {
  readonly repositoryRoot: string;
  readonly schemaRegistryRoot: string;
  /** The registered repositories that `work-item validate` reads dependencies on other repositories from. */
  readonly repositories?: WorkItemValidationOptions['repositories'];
}

/** Runs a Git command that reads only and returns its standard output; `input` is written to its standard input. */
function gitBytes(root: string, args: readonly string[], input?: string): Buffer {
  return execFileSync('git', ['-C', root, ...args], {
    input, stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 1024 * 1024 * 1024,
  });
}

function git(root: string, args: readonly string[]): string {
  return gitBytes(root, args).toString('utf8').trim();
}

/** The output of a Git command, or undefined when it fails. */
function gitOptional(root: string, args: readonly string[]): string | undefined {
  try {
    return git(root, args);
  } catch {
    return undefined;
  }
}

const lines = (text: string): string[] => text.split('\n').filter((line) => line.length > 0);

function compareVersions(left: string, right: string): number {
  const a = left.split('.').map(Number);
  const b = right.split('.').map(Number);
  return a[0]! - b[0]! || a[1]! - b[1]! || a[2]! - b[2]!;
}

/** `base` raised by `impact`, as `nextVersion` of the pre-push hook (scripts/git_hooks.mjs) raises it. */
function raiseVersion(base: string, impact: ReleaseImpact): string {
  const [major, minor, patch] = base.split('.').map(Number) as [number, number, number];
  if (impact === 'major') return `${major + 1}.0.0`;
  if (impact === 'minor') return `${major}.${minor + 1}.0`;
  return `${major}.${minor}.${patch + 1}`;
}

/** The highest annotated SemVer tag reachable from `tip`; a lightweight tag has the object type of its target. */
function baselineTag(root: string, tip: string): string | undefined {
  return lines(git(root, ['for-each-ref', `--merged=${tip}`, '--format=%(objecttype) %(refname:strip=2)', 'refs/tags']))
    .filter((line) => line.startsWith('tag '))
    .map((line) => line.slice('tag '.length))
    .filter((name) => SEMVER_TAG.test(name))
    .sort(compareVersions)
    .at(-1);
}

/** The object ID of every work-item.json of `commit`, by work-item ID. */
function recordObjects(root: string, commit: string): Map<string, string> {
  const records = new Map<string, string>();
  for (const entry of git(root, ['ls-tree', '-r', '-z', '--full-tree', commit, '--', '.docs/work-items']).split('\0')) {
    const [meta, path] = entry.split('\t');
    const workItemId = RECORD_PATH.exec(path ?? '')?.[1];
    if (workItemId !== undefined) records.set(workItemId, meta!.split(' ')[2]!);
  }
  return records;
}

/** The contents of the blobs `objects`, read by one Git process. */
function blobs(root: string, objects: readonly string[]): Map<string, string> {
  const contents = new Map<string, string>();
  if (objects.length === 0) return contents;
  const output = gitBytes(root, ['cat-file', '--batch'], `${objects.join('\n')}\n`);
  let offset = 0;
  while (offset < output.length) {
    const end = output.indexOf(0x0a, offset);
    const [object, , size] = output.subarray(offset, end).toString('utf8').split(' ');
    const start = end + 1;
    contents.set(object!, output.subarray(start, start + Number(size)).toString('utf8'));
    offset = start + Number(size) + 1;
  }
  return contents;
}

type Json = Record<string, unknown>;

function parseRecord(text: string): Json | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Json : undefined;
  } catch {
    return undefined;
  }
}

function impactOf(record: Json): ReleaseImpact | null {
  const impact = (record.versionSuggestion as Json | null | undefined)?.impact;
  return IMPACTS.find((candidate) => candidate === impact) ?? null;
}

/**
 * Every work item whose work-item.json is `complete` at `tip` and not `complete` (or absent) at `baseline`. A record
 * with the same bytes at both commits cannot be one of them, so only the others are read. A record at the tip that is
 * not a JSON object is refused: the check cannot say whether that work item is complete.
 */
function completedSince(root: string, baseline: string, tip: string): CompletedWorkItem[] {
  const before = recordObjects(root, baseline);
  const changed = [...recordObjects(root, tip)].filter(([workItemId, object]) => before.get(workItemId) !== object);
  const contents = blobs(root, changed.flatMap(([workItemId, object]) => [object, ...(before.has(workItemId) ? [before.get(workItemId)!] : [])]));
  const completed: CompletedWorkItem[] = [];
  for (const [workItemId, object] of changed) {
    const record = parseRecord(contents.get(object)!);
    if (record === undefined) throw new DiscoveryError(`Cannot compute the completed set: .docs/work-items/${workItemId}/work-item.json at ${PRIMARY} is not a JSON object.`);
    if (record.status !== 'complete') continue;
    const previous = before.get(workItemId);
    if (previous !== undefined && parseRecord(contents.get(previous)!)?.status === 'complete') continue;
    completed.push({ workItemId, impact: impactOf(record) });
  }
  return completed.sort((left, right) => left.workItemId.localeCompare(right.workItemId, 'en', { numeric: true }));
}

function highestImpact(workItems: readonly CompletedWorkItem[]): ReleaseImpact | undefined {
  return [...IMPACTS].reverse().find((impact) => workItems.some((item) => item.impact === impact));
}

function gate(id: ReleaseGateId, problems: readonly string[]): ReleaseGate {
  return problems.length === 0 ? { id, outcome: 'passed', detail: null } : { id, outcome: 'failed', detail: problems.join('; ') };
}

/** R1: the checkout is on master, HEAD is the master tip, and no tracked file has a staged or unstaged change. */
function primaryBranchGate(root: string, tip: string): ReleaseGate {
  const problems: string[] = [];
  const branch = gitOptional(root, ['symbolic-ref', '--quiet', 'HEAD']);
  if (branch !== PRIMARY_REF) problems.push(branch === undefined ? 'HEAD is detached' : `the checkout is on ${branch.replace(/^refs\/heads\//u, '')}, not on ${PRIMARY}`);
  if (gitOptional(root, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']) !== tip) problems.push(`HEAD is not the ${PRIMARY} tip`);
  // --no-optional-locks: a plain `git status` may rewrite the index file.
  if (git(root, ['--no-optional-locks', 'status', '--porcelain', '--untracked-files=no', '--ignore-submodules=none']) !== '') {
    problems.push('tracked files have uncommitted changes');
  }
  return gate('R1', problems);
}

/** R3: `sdlc work-item validate` passes for every work item of the completed set that has an impact. */
async function recordsValidGate(context: ReleaseCheckContext, workItems: readonly CompletedWorkItem[]): Promise<ReleaseGate> {
  const failing: string[] = [];
  for (const { workItemId, impact } of workItems) {
    if (impact === null) continue;
    let valid = false;
    try {
      valid = (await validateWorkItem(context.repositoryRoot, workItemId, undefined, context.schemaRegistryRoot, { repositories: context.repositories })).valid;
    } catch {
      // A record that the validation cannot read, for example one the checked-out branch does not hold, fails it.
    }
    if (!valid) failing.push(workItemId);
  }
  return gate('R3', failing.length === 0 ? [] : [`sdlc work-item validate fails for ${failing.join(', ')}`]);
}

/** R4: no tag named `version` exists, and `version` is above every SemVer tag, reachable or not. */
function nameGate(root: string, version: string | null): ReleaseGate {
  if (version === null) return { id: 'R4', outcome: 'not-checked', detail: 'there is no version to check' };
  const tags = lines(git(root, ['for-each-ref', '--format=%(refname:strip=2)', 'refs/tags'])).filter((name) => SEMVER_TAG.test(name));
  const problems: string[] = [];
  if (tags.includes(version)) problems.push(`the tag ${version} exists`);
  const above = tags.filter((name) => name !== version && compareVersions(name, version) >= 0).sort(compareVersions);
  if (above.length > 0) problems.push(`${version} is not above the tag ${above.join(', ')}`);
  return gate('R4', problems);
}

export async function checkRelease(context: ReleaseCheckContext): Promise<ReleaseCheckReport> {
  const root = context.repositoryRoot;
  const tip = gitOptional(root, ['rev-parse', '--verify', '--quiet', `${PRIMARY_REF}^{commit}`]);
  if (tip === undefined) throw new DiscoveryError(`The repository has no ${PRIMARY} branch.`);
  const baseline = baselineTag(root, tip);
  if (baseline === undefined) throw new DiscoveryError(`There is no release baseline: no annotated SemVer tag is reachable from ${PRIMARY}.`);
  const workItems = completedSince(root, git(root, ['rev-parse', '--verify', `refs/tags/${baseline}^{commit}`]), tip);
  const impact = highestImpact(workItems);
  const version = impact === undefined ? null : raiseVersion(baseline, impact);
  const gates = [
    primaryBranchGate(root, tip),
    gate('R2', impact !== undefined ? [] : [workItems.length === 0 ? `no work item was completed since ${baseline}` : `no work item completed since ${baseline} has an impact`]),
    await recordsValidGate(context, workItems),
    nameGate(root, version),
  ];
  return {
    schema: RELEASE_CHECK_SCHEMA,
    baseline,
    version,
    workItems,
    gates,
    firstFailingGate: gates.find((candidate) => candidate.outcome === 'failed')?.id ?? null,
  };
}

export function releaseReady(report: ReleaseCheckReport): boolean {
  return report.gates.every((candidate) => candidate.outcome === 'passed');
}

export function formatReleaseCheck(report: ReleaseCheckReport): string[] {
  const width = Math.max(0, ...report.workItems.map((item) => item.workItemId.length));
  const gateLabel = (id: ReleaseGateId): string => `${id} ${GATE_NAMES[id]}`;
  return [
    `Baseline: ${report.baseline}`,
    `Version: ${report.version ?? 'none'}`,
    report.workItems.length === 0 ? 'Completed work items: none' : 'Completed work items:',
    ...report.workItems.map((item) => `  ${item.workItemId.padEnd(width)}  ${item.impact ?? 'none'}`),
    'Gates:',
    ...report.gates.map((candidate) => `  ${gateLabel(candidate.id)}: ${candidate.outcome.replace('-', ' ')}${candidate.detail === null ? '' : ` (${candidate.detail})`}`),
    ...(report.firstFailingGate === null ? [] : [`First failing gate: ${gateLabel(report.firstFailingGate)}.`]),
  ];
}
