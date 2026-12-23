import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js';
import type { ModelAlias } from './model-policy.js';
import { parseRequestDocument, type RequestDocument } from './work-item-request.js';
import { parseSingleYamlDocument } from './yaml-source.js';

/**
 * The stage context of the model policy (WI-0333): `buildModelSelectionContext` builds the model-selection-context/v1
 * value of one planner or implementer start from records read with Git object reads at one pinned source commit, never
 * from a working tree or the index. A missing record or value is null; a malformed or ambiguous record gives a refusal
 * with a stable diagnostic and no context. No rule is evaluated here (WI-0334), no policy function runs and the context
 * holds no read capability (WI-0335), and nothing in dispatch calls the builder (WI-0336). It does not import
 * work-item-dispatch-agents.ts, which is to import this module.
 */

export const MODEL_SELECTION_CONTEXT_SCHEMA = 'https://schemas.handschuh.dev/sdlc/model-selection-context/v1' as const;
export const MODEL_SELECTION_STAGES = ['plan', 'plan-revise', 'implement', 'rework', 'resume'] as const;
export const MODEL_SELECTION_DIAGNOSTIC_CODES = ['invalid-input', 'missing-record', 'malformed-record', 'ambiguous-record', 'unreadable-record'] as const;

export type ModelSelectionStage = (typeof MODEL_SELECTION_STAGES)[number];
export type ModelSelectionDiagnosticCode = (typeof MODEL_SELECTION_DIAGNOSTIC_CODES)[number];
export type ModelSelectionLevel = 'routine' | 'moderate' | 'high';

export interface ModelSelectionScore {
  readonly schema: string;
  readonly workItemId: string;
  readonly scoredBy: string;
  readonly scoredAt: string;
  /** `complexity`, `risk`, `levelOfEffort` and every custom key the record holds. */
  readonly scores: Readonly<Record<string, { readonly level: ModelSelectionLevel; readonly rationale: string }>>;
}

export interface ModelSelectionSource {
  readonly paths: readonly string[];
  readonly schema: string | null;
  readonly commit: string;
}

/** A canonical count: both members are null while the record it is counted from is missing or not yet defined. */
export interface ModelSelectionCount {
  readonly count: number | null;
  readonly source: ModelSelectionSource | null;
}

export interface ModelSelectionPlanning {
  readonly tier: ModelSelectionLevel | null;
  readonly complexity: { readonly planning: ModelSelectionLevel | null; readonly implementation: ModelSelectionLevel | null; readonly testing: ModelSelectionLevel | null };
  readonly requirements: ModelSelectionCount;
  readonly acceptanceCriteria: ModelSelectionCount;
  readonly testCases: ModelSelectionCount;
  readonly tasks: ModelSelectionCount;
  readonly strategyRounds: ModelSelectionCount & { readonly declinedRounds: readonly number[] | null };
  readonly upgraded: boolean | null;
}

export interface ModelSelectionContext {
  readonly schema: typeof MODEL_SELECTION_CONTEXT_SCHEMA;
  readonly role: 'planner' | 'implementer';
  readonly stage: ModelSelectionStage;
  readonly round: number;
  readonly workItem: { readonly id: string; readonly title: string; readonly status: string; readonly priority: string | null; readonly request: string };
  readonly score: ModelSelectionScore | null;
  readonly planning: ModelSelectionPlanning | null;
  readonly branches: { readonly primary: string; readonly planning: string | null };
  readonly source: { readonly ref: string; readonly commit: string };
  readonly policyCommit: string | null;
  readonly configuration: {
    readonly modelAliases: readonly ModelAlias[];
    readonly planner: { readonly model: ModelAlias; readonly upgradeModel: ModelAlias; readonly upgradeAfterFailedRounds: number };
  };
}

/** Why there is no context. It is built from fixed texts and the values it names, so one defect gives one diagnostic. */
export interface ModelSelectionDiagnostic {
  readonly code: ModelSelectionDiagnosticCode;
  readonly stage: string;
  readonly workItemId: string;
  /** The repository-relative paths of the records concerned; empty for an input or the orchestrator item state. */
  readonly paths: readonly string[];
  /** The source commit, or null when the refusal came before one was chosen. */
  readonly commit: string | null;
  readonly message: string;
}

export type ModelSelectionContextResult =
  | { readonly ok: true; readonly context: ModelSelectionContext }
  | { readonly ok: false; readonly diagnostic: ModelSelectionDiagnostic };

export interface BuildModelSelectionContextOptions {
  /** A path inside the repository (the main checkout or a linked worktree). */
  readonly repository: string;
  readonly workItemId: string;
  /** One of MODEL_SELECTION_STAGES. */
  readonly stage: string;
  /** An integer of at least 0. */
  readonly round: number;
  /** The orchestrator item state of the work item, as `readItemState` gives it; no state file is read here. */
  readonly itemState: Readonly<Record<string, unknown>>;
  /** The resolved orchestrator configuration, as `resolveConfiguration` gives it. */
  readonly configuration: Readonly<Record<string, unknown>>;
  /** The commit the `resolveModelPolicy` result names, or null. */
  readonly policyCommit: string | null;
  /** A commit to read instead of the tip of the stage's branch, as its full commit ID. */
  readonly sourceCommit?: string;
}

const WORK_ITEMS = '.docs/work-items';
const WORK_ITEM_ID = /^[A-Z]{1,10}-[0-9]+$/u;
const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const ROUND_FILE = /^round-([0-9]+)\.json$/u;
const TASK_FILE = /\.(?:ya?ml|json)$/u;
const LEVELS: readonly ModelSelectionLevel[] = ['routine', 'moderate', 'high'];
/** The statuses of a test-strategy task whose strategy is finished. */
const FINISHED_STRATEGY_STATUSES = ['defined', 'awaiting-review', 'complete'];

const SCHEMA_BASE = 'https://schemas.handschuh.dev/sdlc';
/** The registered schema versions of each record, by the URI the record names, relative to the sdlc root. */
const WORK_ITEM_SCHEMAS: Readonly<Record<string, string>> = Object.fromEntries(
  [2, 3, 4].map((version) => [`${SCHEMA_BASE}/work-item/v${version}`, `schemas/work-item/v${version}/work-item.schema.json`]),
);
const SCORE_SCHEMAS: Readonly<Record<string, string>> = { [`${SCHEMA_BASE}/work-item-score/v1`]: 'schemas/work-item-score/v1/work-item-score.schema.json' };
const ENVELOPE_SCHEMA = `${SCHEMA_BASE}/task-envelope/v1`;
const ENVELOPE_SCHEMAS: Readonly<Record<string, string>> = { [ENVELOPE_SCHEMA]: 'schemas/sdlc-task-envelope/v1/sdlc-task-envelope.schema.json' };
const STRATEGY_SCHEMAS: Readonly<Record<string, string>> = Object.fromEntries(
  [1, 2].map((version) => [`${SCHEMA_BASE}/task-test-strategy/v${version}`, `schemas/sdlc-task-test-strategy/v${version}/sdlc-task-test-strategy.schema.json`]),
);

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Thrown inside the builder only; `buildModelSelectionContext` returns it as the diagnostic. */
class Refusal extends Error {
  constructor(readonly code: ModelSelectionDiagnosticCode, readonly problem: string, readonly paths: readonly string[] = []) {
    super(problem);
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// The installation: its schemas and configuration module (from src/core/ or dist/core/)

const packageRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)));

interface ConfigurationModule {
  readonly MODEL_ALIASES: readonly ModelAlias[];
  primaryBranchOf(root: string): string | undefined;
}

let configurationModule: ConfigurationModule | undefined;
function configurationRules(): ConfigurationModule {
  configurationModule ??= createRequire(import.meta.url)('../../.claude/scripts/sdlc-configuration.mjs') as ConfigurationModule;
  return configurationModule;
}

const validators = new Map<string, ValidateFunction>();

/**
 * The compiled schema at `path` below the sdlc root, compiled once. Every schema a `$ref` of it reaches is registered
 * first: a relative reference names a file relative to the referring one, and a URI `.../sdlc/<name>/v1` names
 * schemas/common/v1/sdlc-<name>.schema.json. Formats are not checked.
 */
function validator(path: string): ValidateFunction {
  const known = validators.get(path);
  if (known !== undefined) return known;
  const ajv = new Ajv2020({ strict: false, validateFormats: false });
  const file = resolve(packageRoot, path);
  const schema = JSON.parse(readFileSync(file, 'utf8')) as Json & { $id: string };
  const registered = new Set<string>([schema.$id]);
  const register = (node: unknown, base: string, baseFile: string): void => {
    if (Array.isArray(node)) {
      for (const entry of node) register(entry, base, baseFile);
      return;
    }
    if (!isObject(node)) return;
    for (const [key, value] of Object.entries(node)) {
      if (key === 'examples') continue;
      if (key !== '$ref' || typeof value !== 'string' || value.startsWith('#')) {
        register(value, base, baseFile);
        continue;
      }
      const uri = new URL(value, base);
      uri.hash = '';
      if (registered.has(uri.href)) continue;
      registered.add(uri.href);
      const relative = !/^[a-z]+:/u.test(value);
      const target = relative
        ? resolve(dirname(baseFile), value.split('#')[0]!)
        : resolve(packageRoot, 'schemas/common/v1', `sdlc-${/\/sdlc\/(.+)\/v1$/u.exec(uri.pathname)?.[1] ?? ''}.schema.json`);
      const { $id: _id, ...referenced } = JSON.parse(readFileSync(target, 'utf8')) as Json;
      ajv.addSchema(referenced, uri.href);
      register(referenced, uri.href, target);
    }
  };
  register(schema, schema.$id, file);
  const compiled = ajv.compile(schema);
  validators.set(path, compiled);
  return compiled;
}

/** Refuses `value` unless it validates against the version of `schemas` that `uri` names. */
function requireValid(value: unknown, uri: unknown, schemas: Readonly<Record<string, string>>, path: string): string {
  const schemaPath = typeof uri === 'string' && Object.hasOwn(schemas, uri) ? schemas[uri] : undefined;
  if (schemaPath === undefined) throw new Refusal('malformed-record', 'names no registered schema version', [path]);
  const validate = validator(schemaPath);
  if (validate(value) !== true) {
    const error = validate.errors?.[0];
    throw new Refusal('malformed-record', `does not validate against ${String(uri)}: ${error?.instancePath || 'the document'} ${error?.message ?? 'is invalid'}`, [path]);
  }
  return uri as string;
}

// ---------------------------------------------------------------------------------------------------------------------
// Git object reads

const REPOSITORY_LOCATING_VARIABLES = ['GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR', 'GIT_CONFIG', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_PARAMETERS', 'GIT_DIR',
  'GIT_GRAFT_FILE', 'GIT_IMPLICIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_INTERNAL_SUPER_PREFIX', 'GIT_NAMESPACE', 'GIT_NO_REPLACE_OBJECTS',
  'GIT_OBJECT_DIRECTORY', 'GIT_PREFIX', 'GIT_REPLACE_REF_BASE', 'GIT_SHALLOW_FILE', 'GIT_WORK_TREE'];

/** Runs a read-only Git command in `directory`; undefined when it fails. */
function readGit(directory: string, args: readonly string[]): string | undefined {
  const environment: NodeJS.ProcessEnv = { ...process.env };
  for (const name of REPOSITORY_LOCATING_VARIABLES) delete environment[name];
  environment.GIT_NO_LAZY_FETCH = '1';
  environment.GIT_LITERAL_PATHSPECS = '1';
  try {
    return execFileSync('git', ['-C', directory, ...args], { encoding: 'utf8', env: environment, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 });
  } catch {
    return undefined;
  }
}

const commitOf = (repository: string, revision: string): string | undefined => readGit(repository, ['rev-parse', '--verify', '--quiet', `${revision}^{commit}`])?.trim();

interface TreeEntry {
  readonly mode: string;
  readonly type: string;
  readonly sha: string;
}

/** The committed files of one commit at and below the listed paths; nothing else is ever read. */
class CommittedFiles {
  private readonly entries = new Map<string, TreeEntry>();

  constructor(private readonly repository: string, readonly commit: string) {}

  /** Lists `path`, its ancestors and everything below it. */
  list(path: string): void {
    const listed = readGit(this.repository, ['ls-tree', '-r', '-t', '-z', '--full-tree', this.commit, '--', path]);
    if (listed === undefined) throw new Refusal('unreadable-record', 'could not be listed', [path]);
    for (const line of listed.split('\0')) {
      const match = /^([0-7]{6}) (\w+) ([0-9a-f]{40,64})\t(.*)$/su.exec(line);
      if (match !== null) this.entries.set(match[4]!, { mode: match[1]!, type: match[2]!, sha: match[3]! });
    }
  }

  /** The text of the regular file at `path`; undefined when the commit has nothing there. */
  read(path: string): string | undefined {
    this.directory(path.slice(0, path.lastIndexOf('/')));
    const entry = this.entries.get(path);
    if (entry === undefined) return undefined;
    if (entry.type !== 'blob' || (entry.mode !== '100644' && entry.mode !== '100755')) throw new Refusal('malformed-record', 'is not a regular file', [path]);
    const text = readGit(this.repository, ['cat-file', 'blob', entry.sha]);
    if (text === undefined) throw new Refusal('unreadable-record', 'could not be read', [path]);
    return text;
  }

  /** The names directly in the directory `path`, sorted; none when the commit has nothing there. */
  names(path: string): string[] {
    this.directory(path);
    const prefix = `${path}/`;
    return [...this.entries.keys()].filter((name) => name.startsWith(prefix) && !name.includes('/', prefix.length)).map((name) => name.slice(prefix.length)).sort();
  }

  /** Refuses a path, or an ancestor of it, that the commit holds as anything but a directory. */
  private directory(path: string): void {
    const segments = path.split('/');
    for (let length = 1; length <= segments.length; length += 1) {
      const prefix = segments.slice(0, length).join('/');
      const entry = this.entries.get(prefix);
      if (entry !== undefined && entry.type !== 'tree') throw new Refusal('malformed-record', 'is not a directory', [prefix]);
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// The records

function parseJson(text: string, path: string): Json {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Refusal('malformed-record', 'is not valid JSON', [path]);
  }
  if (!isObject(value)) throw new Refusal('malformed-record', 'does not hold a JSON object', [path]);
  return value;
}

/** Refuses a record that does not name the work item it belongs to. */
function requireOwn(record: Json, workItemId: string, path: string): void {
  if (record.workItemId !== workItemId) throw new Refusal('malformed-record', `does not name the work item ${workItemId}`, [path]);
}

/** Refuses the second occurrence of an identifier. */
function requireUnique(identifiers: readonly string[], what: string, path: string): void {
  const repeated = identifiers.find((identifier, index) => identifiers.indexOf(identifier) !== index);
  if (repeated !== undefined) throw new Refusal('malformed-record', `holds the ${what} ${repeated} twice`, [path]);
}

interface Requirement {
  readonly id: string;
  readonly acceptanceCriteria: ReadonlyArray<{ readonly id: string }>;
}

interface WorkItemRecord {
  readonly path: string;
  readonly schema: string;
  readonly title: string;
  readonly status: string;
  readonly priority?: string;
  readonly request: { readonly text: string };
  readonly stepsPath: string;
  readonly complexity?: Partial<ModelSelectionPlanning['complexity']>;
  readonly requirements: { readonly items: readonly Requirement[] };
}

/** The work-item.json of the work item, or undefined when the commit has none. */
function readWorkItem(files: CommittedFiles, workItemId: string, path: string): WorkItemRecord | undefined {
  const text = files.read(path);
  if (text === undefined) return undefined;
  const value = parseJson(text, path);
  const schema = requireValid(value, value.schema, WORK_ITEM_SCHEMAS, path);
  requireOwn(value, workItemId, path);
  const record = { ...value, path, schema } as unknown as WorkItemRecord;
  requireUnique(record.requirements.items.map((requirement) => requirement.id), 'requirement ID', path);
  requireUnique(record.requirements.items.flatMap((requirement) => requirement.acceptanceCriteria.map((criterion) => criterion.id)), 'acceptance-criterion ID', path);
  return record;
}

/** The work item of the context for a work item without work-item.json, from its request document. */
function requestedWorkItem(files: CommittedFiles, workItemId: string, recordPath: string, requestPath: string): ModelSelectionContext['workItem'] {
  const text = files.read(requestPath);
  if (text === undefined) throw new Refusal('missing-record', 'do not exist: the work item has no record', [recordPath, requestPath]);
  let document: RequestDocument | undefined;
  try {
    document = parseRequestDocument(text);
  } catch {
    // The parser throws rather than declines on some front matter, for example an unresolved YAML alias.
    document = undefined;
  }
  if (document === undefined) throw new Refusal('malformed-record', 'breaks the request document rule', [requestPath]);
  return { id: workItemId, title: document.title, status: document.status ?? 'written', priority: document.priority ?? 'medium', request: document.body };
}

function readScore(files: CommittedFiles, workItemId: string, path: string): ModelSelectionScore | null {
  const text = files.read(path);
  if (text === undefined) return null;
  const value = parseJson(text, path);
  requireValid(value, value.schema, SCORE_SCHEMAS, path);
  requireOwn(value, workItemId, path);
  return value as unknown as ModelSelectionScore;
}

interface StrategyRound {
  readonly path: string;
  readonly round: number;
  readonly verdict: unknown;
}

/** The strategy-review round records of the work item, by round number. */
function readRounds(files: CommittedFiles, workItemId: string): StrategyRound[] {
  const directory = `${WORK_ITEMS}/${workItemId}/strategy-review`;
  const rounds = new Map<number, StrategyRound>();
  for (const name of files.names(directory)) {
    const match = ROUND_FILE.exec(name);
    if (match === null) continue;
    const path = `${directory}/${name}`;
    const round = Number(match[1]);
    const other = rounds.get(round);
    if (other !== undefined) throw new Refusal('ambiguous-record', `both record strategy round ${round}`, [other.path, path].sort());
    const value = parseJson(files.read(path) ?? '', path);
    requireOwn(value, workItemId, path);
    if (value.round !== round) throw new Refusal('malformed-record', `does not record round ${round}, the number of its file name`, [path]);
    rounds.set(round, { path, round, verdict: value.verdict });
  }
  return [...rounds.values()].sort((left, right) => left.round - right.round);
}

interface TaskRecord {
  readonly path: string;
  readonly taskUid: string;
  readonly taskType: string;
  readonly task: { readonly status: string; readonly taskSchema: string; readonly intent?: unknown; readonly result?: unknown };
}

/** The task envelopes directly under `stepsPath`, sorted by path. */
function readTasks(files: CommittedFiles, workItemId: string, stepsPath: string): TaskRecord[] {
  const directory = stepsPath.replace(/\/+$/u, '');
  if (directory.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw new Refusal('malformed-record', 'has a stepsPath that is not a repository-relative directory', [`${WORK_ITEMS}/${workItemId}/work-item.json`]);
  }
  files.list(directory);
  const tasks: TaskRecord[] = [];
  for (const name of files.names(directory)) {
    if (!TASK_FILE.test(name)) continue;
    const path = `${directory}/${name}`;
    const text = files.read(path) ?? '';
    let value: unknown;
    try {
      // A YAML document can hold what JSON cannot, such as an alias of one of its own ancestors.
      value = JSON.parse(name.endsWith('.json') ? text : JSON.stringify(parseSingleYamlDocument(text)));
    } catch {
      throw new Refusal('malformed-record', 'is not one valid document', [path]);
    }
    requireValid(value, isObject(value) ? value.schema : undefined, ENVELOPE_SCHEMAS, path);
    requireOwn(value as Json, workItemId, path);
    const envelope = value as Omit<TaskRecord, 'path'>;
    const other = tasks.find((task) => task.taskUid === envelope.taskUid);
    if (other !== undefined) throw new Refusal('ambiguous-record', `both have the taskUid ${envelope.taskUid}`, [other.path, path].sort());
    tasks.push({ ...envelope, path });
  }
  return tasks;
}

const uncounted: ModelSelectionCount = { count: null, source: null };

function counted(count: number, paths: readonly string[], schema: string | null, commit: string): ModelSelectionCount {
  return { count, source: { paths: [...paths].sort(), schema, commit } };
}

/**
 * The test cases of the one test-strategy task that is not superseded: null while there is none or it is not
 * finished, a refusal when there are several or the selected one is invalid.
 */
function countTestCases(tasks: readonly TaskRecord[], commit: string): ModelSelectionCount {
  const current = tasks.filter((task) => task.taskType === 'test-strategy' && task.task.status !== 'superseded');
  if (current.length === 0) return uncounted;
  if (current.length > 1) throw new Refusal('ambiguous-record', 'are all current test strategies', current.map((task) => task.path));
  const { path, task } = current[0]!;
  // The payload of the task-specific schema, as work-item validation builds it; JSON drops an absent member.
  const payload = JSON.parse(JSON.stringify({ status: task.status, intent: task.intent, result: task.result })) as Json;
  const schema = requireValid(payload, task.taskSchema, STRATEGY_SCHEMAS, path);
  const result = payload.result as { status?: unknown; testCases?: ReadonlyArray<{ id: string }> } | null | undefined;
  if (!FINISHED_STRATEGY_STATUSES.includes(task.status) || result?.status !== 'defined' || result.testCases === undefined) return uncounted;
  requireUnique(result.testCases.map((testCase) => testCase.id), 'test-case ID', path);
  return counted(result.testCases.length, [path], schema, commit);
}

type RecordCounts = Pick<ModelSelectionPlanning, 'requirements' | 'acceptanceCriteria' | 'testCases' | 'tasks'>;

/** The counts that need work-item.json, while there is none. */
const recordless: RecordCounts = { requirements: uncounted, acceptanceCriteria: uncounted, testCases: uncounted, tasks: uncounted };

/** The counts taken from work-item.json and from the task records under its stepsPath. */
function recordCounts(record: WorkItemRecord, tasks: readonly TaskRecord[], commit: string): RecordCounts {
  const { items } = record.requirements;
  const current = tasks.filter((task) => task.task.status !== 'superseded');
  return {
    requirements: counted(items.length, [record.path], record.schema, commit),
    acceptanceCriteria: counted(items.reduce((sum, requirement) => sum + requirement.acceptanceCriteria.length, 0), [record.path], record.schema, commit),
    testCases: countTestCases(tasks, commit),
    tasks: counted(current.length, current.map((task) => task.path), ENVELOPE_SCHEMA, commit),
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// The planner state

interface PlannerState {
  readonly tier: ModelSelectionLevel | null;
  readonly declinedRounds: readonly number[];
  readonly upgraded: boolean;
}

/**
 * Tier, declined rounds and upgrade state of a planner start, as `classifyPlanning` of the dispatch classification
 * determines them, without its comparison of the upgrade model with the planner model, which chooses a model.
 */
function plannerState(itemState: Json, stage: ModelSelectionStage, newest: StrategyRound | undefined, threshold: number): PlannerState {
  const planning = itemState.planning ?? {};
  if (!isObject(planning)) throw new Refusal('malformed-record', 'the item state\'s planning is not an object');
  const tier = planning.tier === undefined || planning.tier === null || planning.tier === '' ? null : planning.tier as ModelSelectionLevel;
  if (tier !== null && !LEVELS.includes(tier)) throw new Refusal('malformed-record', `the item state's planning.tier is not one of ${LEVELS.join(', ')}`);
  let declinedRounds: number[] = [];
  if (planning.status === 'findings-declined') {
    if (!Number.isSafeInteger(planning.round) || (planning.round as number) < 1) throw new Refusal('malformed-record', 'the item state declines findings without a round of at least 1');
    declinedRounds = [planning.round as number];
  }
  const upgraded = planning.upgraded === true || (stage === 'plan-revise' && newest?.verdict === 'revise' && newest.round >= threshold);
  return { tier, declinedRounds, upgraded };
}

// ---------------------------------------------------------------------------------------------------------------------
// The builder

interface Inputs {
  readonly stage: ModelSelectionStage;
  readonly configuration: ModelSelectionContext['configuration'];
}

function checkInputs(options: BuildModelSelectionContextOptions): Inputs {
  const invalid = (problem: string): never => { throw new Refusal('invalid-input', problem); };
  if (!WORK_ITEM_ID.test(options.workItemId)) invalid('the work item ID is not a work item ID');
  if (!(MODEL_SELECTION_STAGES as readonly string[]).includes(options.stage)) invalid(`the stage is not one of ${MODEL_SELECTION_STAGES.join(', ')}`);
  if (!Number.isSafeInteger(options.round) || options.round < 0) invalid('the round is not an integer of at least 0');
  if (!isObject(options.itemState)) invalid('the item state is not an object');
  if (options.policyCommit !== null && !COMMIT_ID.test(options.policyCommit)) invalid('the policy commit is not a commit ID');
  const aliases = configurationRules().MODEL_ALIASES;
  const planner = (isObject(options.configuration) && isObject(options.configuration.planner) ? options.configuration.planner : {}) as Json;
  const { model, upgradeModel, upgradeAfterFailedRounds } = planner;
  if (!aliases.includes(model as ModelAlias) || !aliases.includes(upgradeModel as ModelAlias) || !Number.isSafeInteger(upgradeAfterFailedRounds) || (upgradeAfterFailedRounds as number) < 1) {
    invalid('the configuration has no valid planner settings');
  }
  return {
    stage: options.stage as ModelSelectionStage,
    configuration: {
      modelAliases: [...aliases],
      planner: { model: model as ModelAlias, upgradeModel: upgradeModel as ModelAlias, upgradeAfterFailedRounds: upgradeAfterFailedRounds as number },
    },
  };
}

interface Pinned {
  readonly primary: string;
  readonly ref: string;
  readonly commit: string;
}

/** The branch of the stage and the one commit every record is read at. */
function pin(options: BuildModelSelectionContextOptions, planner: boolean): Pinned {
  const primary = configurationRules().primaryBranchOf(options.repository);
  if (primary === undefined) throw new Refusal('invalid-input', 'the repository has no primary branch');
  const planning = `refs/heads/${options.workItemId}-planning`;
  const planningTip = planner ? commitOf(options.repository, planning) : undefined;
  const ref = planningTip === undefined ? `refs/heads/${primary}` : planning;
  const { sourceCommit } = options;
  if (sourceCommit !== undefined && (!COMMIT_ID.test(sourceCommit) || commitOf(options.repository, sourceCommit) !== sourceCommit)) {
    throw new Refusal('invalid-input', 'the pinned source commit is not a commit of the repository');
  }
  const commit = sourceCommit ?? planningTip ?? commitOf(options.repository, ref);
  if (commit === undefined) throw new Refusal('unreadable-record', 'the tip of the primary branch could not be read');
  return { primary, ref, commit };
}

function buildContext(options: BuildModelSelectionContextOptions, onCommit: (commit: string) => void): ModelSelectionContext {
  const { stage, configuration } = checkInputs(options);
  const { workItemId } = options;
  const planner = stage === 'plan' || stage === 'plan-revise';
  const { primary, ref, commit } = pin(options, planner);
  onCommit(commit);

  const base = `${WORK_ITEMS}/${workItemId}`;
  const files = new CommittedFiles(options.repository, commit);
  files.list(base);
  const recordPath = `${base}/work-item.json`;
  const record = readWorkItem(files, workItemId, recordPath);
  const workItem = record === undefined
    ? requestedWorkItem(files, workItemId, recordPath, `${base}/work-item-request.md`)
    : { id: workItemId, title: record.title, status: record.status, priority: record.priority ?? null, request: record.request.text };
  const score = readScore(files, workItemId, `${base}/work-item-score.json`);

  let planning: ModelSelectionPlanning | null = null;
  if (planner || record !== undefined) {
    const rounds = readRounds(files, workItemId);
    const tasks = record === undefined ? undefined : readTasks(files, workItemId, record.stepsPath);
    // The planning state is cleared when the plan lands, so an implementer start has no evidence of it.
    const state = planner ? plannerState(options.itemState as Json, stage, rounds.at(-1), configuration.planner.upgradeAfterFailedRounds) : undefined;
    planning = {
      tier: state?.tier ?? null,
      complexity: {
        planning: record?.complexity?.planning ?? null,
        implementation: record?.complexity?.implementation ?? null,
        testing: record?.complexity?.testing ?? null,
      },
      ...(record === undefined || tasks === undefined ? recordless : recordCounts(record, tasks, commit)),
      strategyRounds: { ...counted(rounds.length, rounds.map((round) => round.path), null, commit), declinedRounds: state?.declinedRounds ?? null },
      upgraded: state?.upgraded ?? null,
    };
  }

  return {
    schema: MODEL_SELECTION_CONTEXT_SCHEMA,
    role: planner ? 'planner' : 'implementer',
    stage,
    round: options.round,
    workItem,
    score,
    planning,
    branches: { primary, planning: planner ? `${workItemId}-planning` : null },
    source: { ref, commit },
    policyCommit: options.policyCommit,
    configuration,
  };
}

/**
 * Builds the model-selection-context/v1 value of one planner or implementer start. The source commit is the one the
 * caller pins, otherwise the tip of `<ID>-planning` (of the primary branch while that branch does not exist) for `plan`
 * and `plan-revise`, and the tip of the primary branch for `implement`, `rework` and `resume`. Returns the context, or
 * the diagnostic of the first input or record that does not allow one. Synchronous, and it writes nothing.
 */
export function buildModelSelectionContext(options: BuildModelSelectionContextOptions): ModelSelectionContextResult {
  let commit: string | null = null;
  try {
    return { ok: true, context: buildContext(options, (pinned) => { commit = pinned; }) };
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    const { stage, workItemId } = options;
    const subject = error.paths.length === 0 ? '' : `${error.paths.join(', ')} `;
    const at = commit === null ? '' : ` at commit ${commit}`;
    return { ok: false, diagnostic: { code: error.code, stage, workItemId, paths: error.paths, commit, message: `${workItemId} ${stage}: ${subject}${error.problem}${at}` } };
  }
}
