/**
 * Task lifecycle policy loading and the shared dependency-satisfaction rule.
 *
 * `loadTaskLifecyclePolicy(schemasDirectory, taskSchemaUri)` reads, without writing anything, the
 * `x-sdlc-task-lifecycle` metadata of the task schema that a supported task schema URI names, and
 * returns its declared status names and its dependency-satisfaction declaration. A supported URI has
 * exactly the form `https://schemas.handschuh.dev/sdlc/task-<type>/v<N>` (type `[a-z0-9][a-z0-9-]*`, N a
 * positive integer without a leading zero) and maps to
 * `<schemasDirectory>/sdlc-task-<type>/v<N>/sdlc-task-<type>.schema.json`, where `schemasDirectory` is
 * the schemas directory itself, not the package root.
 *
 * `isDependencySatisfied(dependencyPolicy, dependencyStatus, dependentTaskType)` is the one pure
 * function that decides whether a dependency task in a lifecycle status satisfies a dependent task of a
 * type. It reads only the provider-side metadata of the dependency task's schema:
 *
 * ```json
 * "x-sdlc-task-lifecycle": {
 *   "statuses": { "planned": {}, "defined": {}, "awaiting-review": {}, "complete": {} },
 *   "dependencySatisfaction": {
 *     "default": ["defined", "awaiting-review", "complete"],
 *     "byDependentTaskType": { "review": ["complete"] }
 *   }
 * }
 * ```
 *
 * - `dependencySatisfaction` is optional and closed: only `default` and `byDependentTaskType`.
 * - `default` lists the statuses of a task of this schema that satisfy any dependent task.
 * - `byDependentTaskType` maps a dependent task type (`^[a-z][a-z0-9-]*$`) to a list that replaces
 *   `default` for dependents of exactly that type (case-sensitive), whether narrower or wider.
 * - Every list is a non-empty array of unique statuses declared in `statuses` and includes `complete`,
 *   so a dependency that reaches `complete` always satisfies.
 * - Precedence: the exact `byDependentTaskType` entry, otherwise `default`, otherwise `["complete"]`.
 *   Without a declaration only `complete` satisfies, which is the rule `task next` applies today.
 * - Every other lifecycle key (such as `transitions`, `processingStatusMap`, or the prototype `startable`)
 *   is tolerated by the loader and ignored by the rule.
 *
 * `task next` does not use this module yet; a later work item switches it to `isDependencySatisfied`.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

/** The dependency-satisfaction declaration of a task schema's lifecycle metadata. */
export interface DependencySatisfaction {
  /** Statuses of a task of this schema that satisfy any dependent task without its own entry. */
  readonly default?: readonly string[];
  /** Per dependent task type, the statuses that replace `default` for dependents of that type. */
  readonly byDependentTaskType?: Readonly<Record<string, readonly string[]>>;
}

/** The lifecycle policy of one task schema, as far as dependency satisfaction needs it. */
export interface TaskLifecyclePolicy {
  /** The status names declared by `x-sdlc-task-lifecycle.statuses`, in declaration order. */
  readonly statuses: readonly string[];
  /** The declared `dependencySatisfaction`, with the same content; absent when the schema declares none. */
  readonly dependencySatisfaction?: DependencySatisfaction;
}

const TASK_SCHEMA_URI = /^https:\/\/schemas\.handschuh\.dev\/sdlc\/task-([a-z0-9][a-z0-9-]*)\/v([1-9][0-9]*)$/u;
const DEPENDENT_TASK_TYPE = /^[a-z][a-z0-9-]*$/u;
const DEPENDENCY_SATISFACTION_KEYS: ReadonlySet<string> = new Set(['default', 'byDependentTaskType']);
const COMPLETE = 'complete';
const COMPLETE_ONLY: readonly string[] = [COMPLETE];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function schemaError(relativePath: string, schemasDirectory: string, cause: string): Error {
  return new Error(`Cannot load task lifecycle policy from ${relativePath} (schemas directory ${schemasDirectory}): ${cause}`);
}

function readStatusList(value: unknown, key: string, declared: ReadonlySet<string>, fail: (cause: string) => Error): string[] {
  if (!Array.isArray(value)) throw fail(`dependencySatisfaction ${key} must be an array of status names.`);
  if (value.length === 0) throw fail(`dependencySatisfaction ${key} must not be empty.`);
  const seen = new Set<string>();
  for (const entry of value as unknown[]) {
    if (typeof entry !== 'string') throw fail(`dependencySatisfaction ${key} must contain only strings; found ${JSON.stringify(entry)}.`);
    if (seen.has(entry)) throw fail(`dependencySatisfaction ${key} contains the duplicate status "${entry}".`);
    if (!declared.has(entry)) throw fail(`dependencySatisfaction ${key} names the status "${entry}", which statuses does not declare.`);
    seen.add(entry);
  }
  if (!seen.has(COMPLETE)) throw fail(`dependencySatisfaction ${key} must include "${COMPLETE}".`);
  return [...seen];
}

function readDependencySatisfaction(value: unknown, declared: ReadonlySet<string>, fail: (cause: string) => Error): DependencySatisfaction {
  if (!isPlainObject(value)) throw fail('dependencySatisfaction must be an object.');
  for (const key of Object.keys(value)) {
    if (!DEPENDENCY_SATISFACTION_KEYS.has(key)) throw fail(`dependencySatisfaction has the unsupported property "${key}"; only default and byDependentTaskType are allowed.`);
  }
  const result: { default?: readonly string[]; byDependentTaskType?: Readonly<Record<string, readonly string[]>> } = {};
  if (Object.hasOwn(value, 'default')) result.default = readStatusList(value.default, 'default', declared, fail);
  if (Object.hasOwn(value, 'byDependentTaskType')) {
    const byType = value.byDependentTaskType;
    if (!isPlainObject(byType)) throw fail('dependencySatisfaction byDependentTaskType must be an object.');
    const entries: Record<string, readonly string[]> = {};
    for (const [dependentType, list] of Object.entries(byType)) {
      if (!DEPENDENT_TASK_TYPE.test(dependentType)) {
        throw fail(`dependencySatisfaction byDependentTaskType has the invalid key ${JSON.stringify(dependentType)}; keys must match ${DEPENDENT_TASK_TYPE.source}.`);
      }
      entries[dependentType] = readStatusList(list, `byDependentTaskType.${dependentType}`, declared, fail);
    }
    result.byDependentTaskType = entries;
  }
  return result;
}

/**
 * Load the lifecycle policy of the task schema that `taskSchemaUri` names from `schemasDirectory`, read-only.
 * Rejects with an Error naming the URI when it is unsupported (before any file is read), or naming the
 * schema-relative path and the cause when the schema is missing, not JSON, has another `$id`, lacks the
 * lifecycle metadata or its statuses, or declares a malformed `dependencySatisfaction`.
 */
export async function loadTaskLifecyclePolicy(schemasDirectory: string, taskSchemaUri: unknown): Promise<TaskLifecyclePolicy> {
  const match = typeof taskSchemaUri === 'string' ? TASK_SCHEMA_URI.exec(taskSchemaUri) : null;
  if (!match) throw new Error(`Unsupported task schema URI: ${String(taskSchemaUri)}`);
  const type = match[1]!;
  const relativePath = `sdlc-task-${type}/v${match[2]}/sdlc-task-${type}.schema.json`;
  const fail = (cause: string): Error => schemaError(relativePath, schemasDirectory, cause);

  let source: string;
  try {
    source = await readFile(join(schemasDirectory, ...relativePath.split('/')), 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw fail(code === 'ENOENT' ? 'the schema file does not exist.' : `the schema file cannot be read (${code ?? String(error)}).`);
  }
  let document: unknown;
  try {
    document = JSON.parse(source);
  } catch (error) {
    throw fail(`the schema file is not valid JSON (${error instanceof Error ? error.message : String(error)}).`);
  }
  if (!isPlainObject(document)) throw fail('the schema document is not a JSON object.');
  if (document.$id !== taskSchemaUri) throw fail(`the schema $id ${JSON.stringify(document.$id)} does not equal ${taskSchemaUri}.`);
  const lifecycle = document['x-sdlc-task-lifecycle'];
  if (!isPlainObject(lifecycle)) throw fail('the schema has no x-sdlc-task-lifecycle object.');
  const statuses = lifecycle.statuses;
  if (!isPlainObject(statuses) || Object.keys(statuses).length === 0) {
    throw fail('x-sdlc-task-lifecycle statuses must be a non-empty object.');
  }
  const statusNames = Object.keys(statuses);
  if (!Object.hasOwn(lifecycle, 'dependencySatisfaction')) return { statuses: statusNames };
  return {
    statuses: statusNames,
    dependencySatisfaction: readDependencySatisfaction(lifecycle.dependencySatisfaction, new Set(statusNames), fail),
  };
}

/**
 * Decide whether a dependency task in `dependencyStatus`, governed by `dependencyPolicy`, satisfies a
 * dependent task of type `dependentTaskType`. Pure: no I/O, no mutation, and no exception for any string.
 */
export function isDependencySatisfied(dependencyPolicy: TaskLifecyclePolicy, dependencyStatus: string, dependentTaskType: string): boolean {
  const declaration = dependencyPolicy.dependencySatisfaction;
  const byType = declaration?.byDependentTaskType;
  const effective = byType !== undefined && Object.hasOwn(byType, dependentTaskType)
    ? byType[dependentTaskType]!
    : declaration?.default ?? COMPLETE_ONLY;
  return effective.includes(dependencyStatus);
}
