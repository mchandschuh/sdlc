import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DiscoveryError } from './discovery.js';
import { wrapSummaryText } from './work-item-summary.js';

export const WORK_ITEM_AMENDMENTS_SCHEMA = 'https://schemas.handschuh.dev/sdlc/cli-work-item-amendments/v1' as const;

const WORK_ITEM_ID = /^[A-Z]{1,10}-[0-9]+$/u;
const REQUIREMENT_ID = /^([A-Z]{1,10}-[0-9]+)_REQ_[0-9]{3,}$/u;
const CRITERION_ID = /^([A-Z]{1,10}-[0-9]+)_REQ_[0-9]{3,}_AC_[0-9]{3,}$/u;
const WORK_ITEMS_DIRECTORY = '.docs/work-items';

type Json = Record<string, unknown>;

function objectValue(value: unknown): Json | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Json : undefined;
}

function arrayValue(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

function stringValue(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** The work item an identifier belongs to and whether it names a requirement or an acceptance criterion; undefined for any other value. */
export function parseRequirementId(id: unknown): { readonly workItemId: string; readonly kind: 'requirement' | 'acceptance-criterion' } | undefined {
  if (typeof id !== 'string') return undefined;
  const criterion = CRITERION_ID.exec(id);
  if (criterion) return { workItemId: criterion[1]!, kind: 'acceptance-criterion' };
  const requirement = REQUIREMENT_ID.exec(id);
  if (requirement) return { workItemId: requirement[1]!, kind: 'requirement' };
  return undefined;
}

/** The requirement identifier that holds an acceptance criterion `<WI>_REQ_nnn_AC_nnn`. */
function requirementOf(id: string): string {
  return id.replace(/_AC_[0-9]{3,}$/u, '');
}

/** One requirement or acceptance criterion of a work-item.json record. */
export interface RecordedRequirement {
  readonly id: string;
  readonly kind: 'requirement' | 'acceptance-criterion';
  readonly description: string;
  readonly amendmentHistory: readonly Json[];
  readonly amends: readonly Json[];
}

/** One work-item.json of the repository: its status, title, and every requirement and acceptance criterion in document order. */
export interface RecordedWorkItem {
  readonly workItemId: string;
  readonly status: string;
  readonly title: string;
  readonly requirements: readonly RecordedRequirement[];
}

function recordedWorkItem(workItemId: string, value: unknown): RecordedWorkItem | undefined {
  const record = objectValue(value);
  if (!record) return undefined;
  const requirements: RecordedRequirement[] = [];
  for (const item of arrayValue(objectValue(record.requirements)?.items)) {
    const requirement = objectValue(item);
    if (!requirement || typeof requirement.id !== 'string') continue;
    requirements.push({
      id: requirement.id,
      kind: 'requirement',
      description: stringValue(requirement.description),
      amendmentHistory: arrayValue(requirement.amendmentHistory).map(objectValue).filter((entry): entry is Json => entry !== undefined),
      amends: arrayValue(requirement.amends).map(objectValue).filter((entry): entry is Json => entry !== undefined),
    });
    for (const criterionValue of arrayValue(requirement.acceptanceCriteria)) {
      const criterion = objectValue(criterionValue);
      if (!criterion || typeof criterion.id !== 'string') continue;
      requirements.push({
        id: criterion.id,
        kind: 'acceptance-criterion',
        description: stringValue(criterion.description),
        amendmentHistory: arrayValue(criterion.amendmentHistory).map(objectValue).filter((entry): entry is Json => entry !== undefined),
        amends: [],
      });
    }
  }
  return { workItemId, status: stringValue(record.status), title: stringValue(record.title), requirements };
}

/**
 * Every work-item.json of the checkout's working tree that is a JSON object, keyed by the work-item directory name,
 * read the way `work-item summary` reads its record. A directory without work-item.json (a request-only work item)
 * and a record that cannot be parsed hold no requirements and are left out.
 */
export async function readRecordedWorkItems(repositoryRoot: string): Promise<Map<string, RecordedWorkItem>> {
  const directory = join(repositoryRoot, WORK_ITEMS_DIRECTORY);
  const records = new Map<string, RecordedWorkItem>();
  if (!existsSync(directory)) return records;
  const names = (await readdir(directory, { withFileTypes: true })).filter((entry) => entry.isDirectory() && WORK_ITEM_ID.test(entry.name)).map((entry) => entry.name).sort();
  for (const name of names) {
    const path = join(directory, name, 'work-item.json');
    if (!existsSync(path)) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(path, 'utf8'));
    } catch {
      continue;
    }
    const record = recordedWorkItem(name, parsed);
    if (record) records.set(name, record);
  }
  return records;
}

/** Findings of `work-item validate` for the amendment links of one record, each with the remediation that fixes it. */
export interface AmendmentLinkValidation {
  /** `Amendment policy:` findings, each naming the path of the offending value. */
  readonly findings: readonly string[];
  /** One remediation per finding, in the same order. */
  readonly remediation: readonly string[];
  /** The `$`-rooted paths of every `amends[].ref`, which the generic reference discovery must not report a second time. */
  readonly linkPaths: readonly string[];
}

/** The `$`-rooted paths of the `ref` of every `amends` entry of a record, whatever its shape. */
export function amendsRefPaths(record: unknown): string[] {
  const paths: string[] = [];
  arrayValue(objectValue(objectValue(record)?.requirements)?.items).forEach((item, requirementIndex) => {
    arrayValue(objectValue(item)?.amends).forEach((_entry, entryIndex) => {
      paths.push(`$.requirements.items[${requirementIndex}].amends[${entryIndex}].ref`);
    });
  });
  return paths;
}

/**
 * Check every `amends[].ref` and every `amendmentHistory[].conflictRefs[]` entry of `record`, the work-item.json of
 * `workItemId`: it must name a requirement or acceptance criterion that some work-item.json of the repository holds,
 * and not one of the validated work item's own. The shape of the entries (kind, reason, previousDescription) is the
 * schema's. A non-string or malformed entry is left to the schema.
 */
export async function validateAmendmentLinks(repositoryRoot: string, workItemId: string, record: unknown): Promise<AmendmentLinkValidation> {
  const findings: string[] = [];
  const remediation: string[] = [];
  const items = arrayValue(objectValue(objectValue(record)?.requirements)?.items);
  const linkPaths = amendsRefPaths(record);
  if (items.length === 0) return { findings, remediation, linkPaths };

  const records = await readRecordedWorkItems(repositoryRoot);
  const check = (path: string, value: unknown, field: string): void => {
    if (typeof value !== 'string') return;
    const parsed = parseRequirementId(value);
    if (!parsed) return;
    if (parsed.workItemId === workItemId) {
      findings.push(`Amendment policy: ${path}: ${value} is a requirement or acceptance criterion of ${workItemId} itself; ${field} names those of other work items.`);
      remediation.push(`Name a requirement or acceptance criterion of another work item in ${path}, or remove the entry.`);
      return;
    }
    const target = records.get(parsed.workItemId);
    const known = target?.requirements.some((requirement) => requirement.id === value && requirement.kind === parsed.kind) === true;
    if (!known) {
      const where = target ? `${WORK_ITEMS_DIRECTORY}/${parsed.workItemId}/work-item.json` : `a work-item.json of ${parsed.workItemId}`;
      findings.push(`Amendment policy: ${path}: ${value} names no ${parsed.kind === 'requirement' ? 'requirement' : 'acceptance criterion'} that ${where} holds.`);
      remediation.push(`Name an existing requirement or acceptance criterion of another work item of this repository in ${path}, or remove the entry.`);
    }
  };

  items.forEach((item, requirementIndex) => {
    const requirement = objectValue(item);
    const base = `$.requirements.items[${requirementIndex}]`;
    arrayValue(requirement?.amends).forEach((entry, entryIndex) => check(`${base}.amends[${entryIndex}].ref`, objectValue(entry)?.ref, 'amends'));
    const histories: Array<[string, unknown]> = [[base, requirement?.amendmentHistory]];
    arrayValue(requirement?.acceptanceCriteria).forEach((criterion, criterionIndex) => {
      histories.push([`${base}.acceptanceCriteria[${criterionIndex}]`, objectValue(criterion)?.amendmentHistory]);
    });
    for (const [path, history] of histories) {
      arrayValue(history).forEach((entry, entryIndex) => {
        arrayValue(objectValue(entry)?.conflictRefs).forEach((ref, refIndex) => check(`${path}.amendmentHistory[${entryIndex}].conflictRefs[${refIndex}]`, ref, 'conflictRefs'));
      });
    }
  });
  return { findings, remediation, linkPaths };
}

/** One `amends` entry of another work item that names a requirement or acceptance criterion of the reported work item. */
export interface AmendingRequirement {
  /** The work item that holds the amending requirement. */
  readonly workItemId: string;
  /** That work item's status. */
  readonly status: string;
  /** The amending requirement. */
  readonly requirementId: string;
  /** What the entry names: the reported identifier, or for an acceptance criterion its requirement. */
  readonly ref: string;
  readonly kind: 'amends' | 'supersedes';
  readonly reason: string;
}

/** One `amendmentHistory` entry of another work item whose `conflictRefs` names a requirement or acceptance criterion of the reported work item. */
export interface ConflictNaming {
  readonly workItemId: string;
  readonly status: string;
  /** The requirement or acceptance criterion whose history holds the entry. */
  readonly id: string;
  readonly reason: string;
}

/** An `amendmentHistory` entry of the reported work item, as recorded. */
export interface HistoryEntry {
  readonly previousDescription: string;
  readonly reason: string;
  readonly conflictRefs: readonly string[];
}

export interface AmendmentItem {
  readonly id: string;
  readonly kind: 'requirement' | 'acceptance-criterion';
  readonly description: string;
  /** True until a requirement of a complete work item amends or supersedes it, or for an acceptance criterion its requirement. */
  readonly inForce: boolean;
  /** The amending requirements of complete work items that the code and tests follow instead; empty while it is in force. */
  readonly followedInstead: readonly AmendingRequirement[];
  readonly amendmentHistory: readonly HistoryEntry[];
  /** Every requirement of another work item whose `amends` names this identifier, and for a criterion those naming its requirement, whatever the amending work item's status. */
  readonly amendedBy: readonly AmendingRequirement[];
  readonly namedConflictingBy: readonly ConflictNaming[];
}

/** One outgoing `amends` entry of the reported work item and what it names. */
export interface OutgoingAmendment {
  /** The requirement of the reported work item that declares the link. */
  readonly requirementId: string;
  readonly ref: string;
  readonly kind: 'amends' | 'supersedes';
  readonly reason: string;
  readonly targetWorkItemId: string | null;
  /** The target work item's status; null when no work-item.json holds the target. */
  readonly targetStatus: string | null;
  readonly targetFound: boolean;
}

export interface WorkItemAmendmentsReport {
  readonly schema: typeof WORK_ITEM_AMENDMENTS_SCHEMA;
  readonly workItemId: string;
  readonly title: string;
  readonly status: string;
  readonly items: readonly AmendmentItem[];
  readonly amends: readonly OutgoingAmendment[];
}

function historyOf(entries: readonly Json[]): HistoryEntry[] {
  return entries.map((entry) => ({
    previousDescription: stringValue(entry.previousDescription),
    reason: stringValue(entry.reason),
    conflictRefs: arrayValue(entry.conflictRefs).filter((ref): ref is string => typeof ref === 'string'),
  }));
}

/**
 * The amendments of one work item, computed from every work-item.json of the checkout and written nowhere: for each
 * requirement and acceptance criterion its history, the requirements of other work items that amend or supersede it,
 * the requirements and criteria whose history names it as conflicting, and whether it is in force; and the work
 * item's own outgoing `amends` links. A requirement is in force until a requirement of a complete work item amends
 * or supersedes it; an acceptance criterion also follows its requirement's amendment.
 */
export async function reportWorkItemAmendments(repositoryRoot: string, workItemId: string): Promise<WorkItemAmendmentsReport> {
  if (!WORK_ITEM_ID.test(workItemId)) throw new DiscoveryError(`Invalid work-item ID: ${workItemId}`);
  const directory = join(repositoryRoot, WORK_ITEMS_DIRECTORY, workItemId);
  if (!existsSync(join(directory, 'work-item.json'))) {
    throw new DiscoveryError(existsSync(join(directory, 'work-item-request.md'))
      ? `Work item ${workItemId} is request-only: it has no work-item.json and so no requirements.`
      : `Work item not found: ${workItemId}`);
  }
  const records = await readRecordedWorkItems(repositoryRoot);
  const own = records.get(workItemId);
  if (!own) throw new DiscoveryError(`Invalid work-item record: ${WORK_ITEMS_DIRECTORY}/${workItemId}/work-item.json`);

  const amending = new Map<string, AmendingRequirement[]>();
  const conflicting = new Map<string, ConflictNaming[]>();
  for (const [otherId, other] of records) {
    if (otherId === workItemId) continue;
    for (const requirement of other.requirements) {
      for (const entry of requirement.amends) {
        const ref = stringValue(entry.ref);
        if (ref === '' || parseRequirementId(ref)?.workItemId !== workItemId) continue;
        const kind = entry.kind === 'supersedes' ? 'supersedes' : 'amends';
        const list = amending.get(ref) ?? [];
        list.push({ workItemId: otherId, status: other.status, requirementId: requirement.id, ref, kind, reason: stringValue(entry.reason) });
        amending.set(ref, list);
      }
      for (const entry of requirement.amendmentHistory) {
        for (const ref of arrayValue(entry.conflictRefs)) {
          if (typeof ref !== 'string' || parseRequirementId(ref)?.workItemId !== workItemId) continue;
          const list = conflicting.get(ref) ?? [];
          list.push({ workItemId: otherId, status: other.status, id: requirement.id, reason: stringValue(entry.reason) });
          conflicting.set(ref, list);
        }
      }
    }
  }

  const items: AmendmentItem[] = own.requirements.map((requirement) => {
    const direct = amending.get(requirement.id) ?? [];
    const viaRequirement = requirement.kind === 'acceptance-criterion' ? amending.get(requirementOf(requirement.id)) ?? [] : [];
    const amendedBy = [...direct, ...viaRequirement];
    const followedInstead = amendedBy.filter((link) => link.status === 'complete');
    return {
      id: requirement.id,
      kind: requirement.kind,
      description: requirement.description,
      inForce: followedInstead.length === 0,
      followedInstead,
      amendmentHistory: historyOf(requirement.amendmentHistory),
      amendedBy,
      namedConflictingBy: conflicting.get(requirement.id) ?? [],
    };
  });

  const outgoing: OutgoingAmendment[] = [];
  for (const requirement of own.requirements) {
    for (const entry of requirement.amends) {
      const ref = stringValue(entry.ref);
      const target = parseRequirementId(ref);
      const targetRecord = target ? records.get(target.workItemId) : undefined;
      const found = targetRecord?.requirements.some((candidate) => candidate.id === ref && candidate.kind === target?.kind) === true;
      outgoing.push({
        requirementId: requirement.id,
        ref,
        kind: entry.kind === 'supersedes' ? 'supersedes' : 'amends',
        reason: stringValue(entry.reason),
        targetWorkItemId: target?.workItemId ?? null,
        targetStatus: found ? targetRecord?.status ?? null : null,
        targetFound: found,
      });
    }
  }
  return { schema: WORK_ITEM_AMENDMENTS_SCHEMA, workItemId, title: own.title, status: own.status, items, amends: outgoing };
}

function linkText(link: AmendingRequirement): string {
  return `${link.requirementId} (${link.workItemId}, ${link.status}, ${link.kind}${link.ref === link.requirementId ? '' : ` of ${link.ref}`}): ${link.reason}`;
}

/** The plain output lines of a report, one line per link, each wrapped like `work-item summary`. */
export function formatWorkItemAmendments(report: WorkItemAmendmentsReport): string[] {
  const lines = [`${report.workItemId}: ${report.title}`, `Status: ${report.status}`];
  for (const item of report.items) {
    lines.push('');
    const state = item.inForce ? 'in force' : `not in force; the code and tests follow ${item.followedInstead.map((link) => `${link.requirementId} (${link.workItemId}, ${link.status})`).join(', ')}`;
    lines.push(`${item.id} [${item.kind}]: ${state}`);
    for (const entry of item.amendmentHistory) {
      lines.push(`  history: replaced "${entry.previousDescription}" because ${entry.reason}${entry.conflictRefs.length > 0 ? `; made to agree with ${entry.conflictRefs.join(', ')}` : ''}`);
    }
    for (const link of item.amendedBy) lines.push(`  ${link.kind === 'supersedes' ? 'superseded' : 'amended'} by ${linkText(link)}`);
    for (const naming of item.namedConflictingBy) lines.push(`  named as conflicting by ${naming.id} (${naming.workItemId}, ${naming.status}): ${naming.reason}`);
  }
  if (report.amends.length > 0) {
    lines.push('', `${report.workItemId} amends:`);
    for (const link of report.amends) {
      const target = link.targetFound ? `${link.targetWorkItemId}, ${link.targetStatus ?? 'unknown status'}` : 'not found';
      lines.push(`  ${link.requirementId} ${link.kind} ${link.ref} (${target}): ${link.reason}`);
    }
  }
  return lines.flatMap((line) => wrapSummaryText(line));
}
