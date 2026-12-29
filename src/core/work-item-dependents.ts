import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DependencyRepositories, parseStoredDependency, type RegisteredCheckouts } from './dependency-reference.js';
import { DiscoveryError } from './discovery.js';
import { repositoryIdentifier } from './global-reference.js';
import { registrySource } from './repository-registry.js';
import { declaredDependencies } from './work-item-dependencies.js';

export const WORK_ITEM_DEPENDENTS_SCHEMA = 'https://schemas.handschuh.dev/sdlc/work-item-dependents/v1' as const;
/** The repository-relative path of the reverse dependency map. */
export const WORK_ITEM_DEPENDENTS_PATH = '.docs/work-item-dependents.json' as const;

const WORK_ITEM_ID = /^[A-Z]{1,10}-[0-9]+$/u;

/** A work-item-dependents/v1 document: under each work item, the work items whose `dependsOn` names it. */
export interface WorkItemDependentsMap {
  readonly schema: typeof WORK_ITEM_DEPENDENTS_SCHEMA;
  readonly dependents: Readonly<Record<string, readonly string[]>>;
}

export interface WorkItemDependentsUpdate {
  /** The repository-relative path of the map. */
  readonly path: typeof WORK_ITEM_DEPENDENTS_PATH;
  /** Whether the map's bytes changed: false when the file already had the rebuilt content. */
  readonly changed: boolean;
  readonly map: WorkItemDependentsMap;
}

/** Whether the record's `dependsOn` holds a `local/<directory name>` reference. */
function hasLocalEntry(record: unknown): boolean {
  const dependsOn = typeof record === 'object' && record !== null ? (record as { dependsOn?: unknown }).dependsOn : undefined;
  return Array.isArray(dependsOn) && dependsOn.some((entry) => parseStoredDependency(entry)?.repositoryId?.startsWith('local/') === true);
}

/** The registered checkouts, which tell whether another repository has a directory name too. */
async function registeredCheckouts(): Promise<RegisteredCheckouts> {
  const source = await registrySource();
  if (source.kind === 'registry') return Object.fromEntries(source.roots.map(({ root }) => [root, root]));
  return source.kind === 'legacy' ? source.map : {};
}

/** Work-item ID order, as discoverWorkItems sorts work-item directories. */
function byWorkItemId(left: string, right: string): number {
  return left.localeCompare(right, undefined, { numeric: true });
}

/**
 * Build the reverse dependency map of `repositoryRoot` from the `dependsOn` of every
 * `.docs/work-items/<ID>/work-item.json`. Every entry that names a work item of this repository, a bare ID or a
 * global reference to this repository (by its repository identifier or its binding id) as classifyDependency classifies them, lists the record's work item (its
 * directory name) under the work item it names; entries for another repository and invalid entries are not
 * recorded. A directory without a work-item.json, or whose name is not a work-item ID, contributes nothing. Every
 * record is read before anything is returned, and one that cannot be read or parsed as JSON throws a
 * DiscoveryError naming its path.
 */
export async function buildWorkItemDependents(repositoryRoot: string): Promise<WorkItemDependentsMap> {
  const directory = join(repositoryRoot, '.docs', 'work-items');
  const names = existsSync(directory)
    ? (await readdir(directory, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && WORK_ITEM_ID.test(entry.name))
      .map((entry) => entry.name)
      .sort(byWorkItemId)
    : [];
  const currentRepositoryId = await repositoryIdentifier(repositoryRoot);
  const records: Array<{ readonly workItemId: string; readonly record: unknown }> = [];
  for (const workItemId of names) {
    const recordPath = join(directory, workItemId, 'work-item.json');
    if (!existsSync(recordPath)) continue;
    let record: unknown;
    try {
      record = JSON.parse(await readFile(recordPath, 'utf8'));
    } catch (error) {
      const reason = error instanceof SyntaxError ? 'it is not valid JSON' : 'it cannot be read';
      throw new DiscoveryError(`Cannot read the work-item record .docs/work-items/${workItemId}/work-item.json: ${reason}; ${WORK_ITEM_DEPENDENTS_PATH} was not changed.`);
    }
    records.push({ workItemId, record });
  }
  // A reference with the binding id of this repository names it as well (WI-0384); no registry is needed for that. A
  // local/ reference needs it: it names no repository while another one has the same directory name.
  const repositories = new DependencyRepositories(repositoryRoot, records.some(({ record }) => hasLocalEntry(record)) ? await registeredCheckouts() : {});
  const dependents = new Map<string, Set<string>>();
  for (const { workItemId, record } of records) {
    for (const dependency of declaredDependencies(record, currentRepositoryId, (id) => repositories.compared(id))) {
      if (dependency.kind !== 'current') continue;
      const list = dependents.get(dependency.workItemId) ?? new Set<string>();
      list.add(workItemId);
      dependents.set(dependency.workItemId, list);
    }
  }
  const sorted: Record<string, string[]> = {};
  for (const key of [...dependents.keys()].sort(byWorkItemId)) sorted[key] = [...dependents.get(key)!].sort(byWorkItemId);
  return { schema: WORK_ITEM_DEPENDENTS_SCHEMA, dependents: sorted };
}

/** The bytes of a map as the command writes them: two-space JSON and a final newline. */
export function serializeWorkItemDependents(map: WorkItemDependentsMap): string {
  return `${JSON.stringify(map, null, 2)}\n`;
}

/**
 * Rebuild .docs/work-item-dependents.json of `repositoryRoot` (see buildWorkItemDependents) and write it when its
 * bytes differ from the file's; an unchanged map is not written. Nothing is committed and no other file changes.
 * When a record cannot be read, the error is thrown before the map is written.
 */
export async function updateWorkItemDependents(repositoryRoot: string): Promise<WorkItemDependentsUpdate> {
  const map = await buildWorkItemDependents(repositoryRoot);
  const bytes = serializeWorkItemDependents(map);
  const path = join(repositoryRoot, WORK_ITEM_DEPENDENTS_PATH);
  let current: string | null = null;
  try {
    current = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new DiscoveryError(`Cannot read ${WORK_ITEM_DEPENDENTS_PATH}; it was not changed.`);
    }
  }
  if (current === bytes) return { path: WORK_ITEM_DEPENDENTS_PATH, changed: false, map };
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, bytes);
  return { path: WORK_ITEM_DEPENDENTS_PATH, changed: true, map };
}
