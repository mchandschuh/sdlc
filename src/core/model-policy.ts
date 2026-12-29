import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { isAbsolute, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ajv2020, type ErrorObject, type ValidateFunction } from 'ajv/dist/2020.js';
import YAML from 'yaml';
import { repositoryIdentitySync } from './repository-identity.js';

/**
 * The model policy of WI-0332: the contract of the Markdown front-matter policy file (schema model-policy/v1), its
 * validator, and `resolveModelPolicy`, which selects exactly one complete policy for planner and implementer model
 * selection. Nothing calls the resolver outside the tests yet: rule evaluation, the stage context, the policy
 * function and the dispatch integration are WI-0333 to WI-0336. The resolver never reads, resolves or loads the module
 * a policy's `function` names, and claims no sandbox.
 */

export const MODEL_POLICY_SCHEMA = 'https://schemas.handschuh.dev/sdlc/model-policy/v1' as const;
export const MODEL_POLICY_SCHEMA_PATH = 'schemas/model-policy/v1/model-policy.schema.json';
/** The committed conventional policy file, relative to the repository root. */
export const CONVENTIONAL_POLICY_PATH = '.sdlc/model-policy.md';
/** The committed team configuration file, relative to the repository root. */
export const COMMITTED_CONFIG_PATH = '.sdlc/config.json';
/** The deepest nesting of `any`, `all` and `not` below the `when` of a rule. */
export const MAX_WHEN_DEPTH = 4;

/** A model alias: `sonnet`, `opus`, `haiku` or `fable`. */
export type ModelAlias = 'sonnet' | 'opus' | 'haiku' | 'fable';

export interface ModelPolicyRule {
  readonly name: string;
  readonly when: Readonly<Record<string, unknown>>;
  readonly model: ModelAlias | null;
}

export interface ModelPolicyRole {
  readonly default: ModelAlias | null;
  /** The planner only. */
  readonly upgrade?: ModelAlias | null;
  readonly rules: readonly ModelPolicyRule[];
}

export interface ModelPolicyFunction {
  readonly module: string;
  readonly export: string;
  readonly timeoutMs?: number;
}

/** A validated model-policy/v1 front matter, as written. */
export interface ModelPolicy {
  readonly schema: typeof MODEL_POLICY_SCHEMA;
  readonly roles: { readonly planner: ModelPolicyRole; readonly implementer: ModelPolicyRole };
  readonly function?: ModelPolicyFunction;
}

export type ModelPolicySource = 'committed-explicit' | 'committed-conventional' | 'user-repository' | 'user' | 'built-in';

export interface ModelPolicySelection {
  readonly ok: true;
  readonly source: ModelPolicySource;
  /** The policy file: repository-relative (read at `commit`) or absolute; null for the built-in policy. */
  readonly file: string | null;
  /** The primary-branch commit a repository-relative file was read at; null otherwise. */
  readonly commit: string | null;
  readonly policy: ModelPolicy;
  /** The file that set `modelPolicy` (a layer file), or null for the conventional file and the built-in policy. */
  readonly settingFile: string | null;
  /** The budget of a policy function, from the configuration. */
  readonly modelFunction: { readonly timeoutMs: number; readonly maxTimeoutMs: number };
}

export interface ModelPolicyRefusal {
  readonly ok: false;
  /** The source that failed, `configuration` for a configuration problem and `environment` for `modelPolicy` in the SDLC_CONFIG layer. */
  readonly source: ModelPolicySource | 'configuration' | 'environment';
  readonly file: string | null;
  readonly problems: readonly string[];
}

export type ModelPolicyResolution = ModelPolicySelection | ModelPolicyRefusal;

export interface ModelPolicyParse {
  readonly policy?: ModelPolicy;
  readonly problems: readonly string[];
}

export interface ParseModelPolicyOptions {
  /** The name the problems give the file. */
  readonly file: string;
  /** The upper bound of `function.timeoutMs`, the configured `modelFunction.maxTimeoutMs`; unchecked when absent. */
  readonly maxTimeoutMs?: number;
}

export interface ResolveModelPolicyOptions {
  /** A path inside the repository (the main checkout or a linked worktree). */
  readonly repository: string;
  /** The sdlc root (checkout or bundle) whose config/defaults.json is the lowest layer; default: the root this module belongs to. */
  readonly sdlcRoot?: string;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly homeDirectory?: string;
}

interface ConfigurationModule {
  primaryBranchOf(root: string): string | undefined;
  resolveConfiguration(options: Record<string, unknown>): {
    config?: Record<string, any>;
    layers: ReadonlyArray<{ layer: string; location: string | null; present: boolean }>;
    problems: readonly string[];
    file?: string;
  };
}

const packageRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)));
let configurationModule: ConfigurationModule | undefined;
/** The one configuration resolution, loaded on first use from the sdlc root this module belongs to (src/core/ or dist/core/). */
function configuration(): ConfigurationModule {
  configurationModule ??= createRequire(import.meta.url)('../../.claude/scripts/sdlc-configuration.mjs') as ConfigurationModule;
  return configurationModule;
}

function isMapping(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// ---------------------------------------------------------------------------------------------------------------------
// The validator
// ---------------------------------------------------------------------------------------------------------------------

const LEVELS = ['routine', 'moderate', 'high'] as const;
const ROLES = ['planner', 'implementer'] as const;
const CUSTOM_SCORE_KEY = /^[a-z][A-Za-z0-9]*$/u;
const SCORE_LEAF = /^score\.scores\.([^.]+)\.level$/u;
const PLANNING_COUNT_LEAF = /^planning\.(requirements|testCases|acceptanceCriteria|tasks|strategyRounds)\.count$/u;
const PLANNING_COMPLEXITY_LEAF = /^planning\.complexity\.(planning|implementation|testing)$/u;

type LeafKind = 'level' | 'count' | 'boolean' | 'role' | 'stage';
const LEAF_EXPECTATION: Readonly<Record<LeafKind, string>> = {
  level: `one of ${LEVELS.join(', ')}`,
  count: 'a finite number',
  boolean: 'true or false',
  role: `one of ${ROLES.join(', ')}`,
  stage: 'a non-empty string',
};

/** The kind of a leaf of the stage context (design 4.2), or the problem with its path. */
function leafKind(path: string): { kind: LeafKind } | { problem: string } {
  const score = SCORE_LEAF.exec(path);
  if (score !== null) {
    return CUSTOM_SCORE_KEY.test(score[1]!) ? { kind: 'level' } : { problem: `score key "${score[1]}" must match ${CUSTOM_SCORE_KEY.source}` };
  }
  if (path === 'planning.tier' || PLANNING_COMPLEXITY_LEAF.test(path)) return { kind: 'level' };
  if (PLANNING_COUNT_LEAF.test(path) || path === 'round') return { kind: 'count' };
  if (path === 'planning.upgraded') return { kind: 'boolean' };
  if (path === 'role') return { kind: 'role' };
  if (path === 'stage') return { kind: 'stage' };
  return { problem: 'is not a leaf of the stage context' };
}

function describe(value: unknown): string {
  if (typeof value === 'number') return String(value);
  return JSON.stringify(value) ?? String(value);
}

function scalarType(value: unknown): 'string' | 'number' | 'boolean' | undefined {
  if (typeof value === 'string') return 'string';
  if (typeof value === 'number') return 'number';
  return typeof value === 'boolean' ? 'boolean' : undefined;
}

/** The problem when `value` does not fit a leaf of `kind`, or undefined. */
function misfit(kind: LeafKind, value: unknown): string | undefined {
  const fits = (() => {
    switch (kind) {
      case 'level': return typeof value === 'string' && (LEVELS as readonly string[]).includes(value);
      case 'count': return typeof value === 'number' && Number.isFinite(value);
      case 'boolean': return typeof value === 'boolean';
      case 'role': return typeof value === 'string' && (ROLES as readonly string[]).includes(value);
      case 'stage': return typeof value === 'string' && value.length > 0;
    }
  })();
  return fits ? undefined : `operand ${describe(value)} does not fit the leaf, which takes ${LEAF_EXPECTATION[kind]}`;
}

/** Checks the operand of one leaf of a `when`. */
function checkOperand(path: string, kind: LeafKind, operand: unknown, report: (message: string) => void): void {
  const at = (message: string): void => report(`"${path}": ${message}`);
  if (operand === null || operand === undefined) {
    at('a null operand matches nothing; use {exists: false} to test for a missing value');
  } else if (Array.isArray(operand)) {
    if (operand.length === 0) {
      at('an empty list matches nothing; give at least one value');
      return;
    }
    const types = new Set(operand.map(scalarType));
    if (types.has(undefined)) at('a list holds scalars only (string, number or boolean)');
    else if (types.size > 1) at('a list holds values of one type, not a mix');
    else for (const entry of operand) { const problem = misfit(kind, entry); if (problem !== undefined) { at(problem); break; } }
  } else if (isMapping(operand)) {
    checkOperator(path, kind, operand, report);
  } else {
    const problem = misfit(kind, operand);
    if (problem !== undefined) at(problem);
  }
}

function checkOperator(path: string, kind: LeafKind, operand: Record<string, unknown>, report: (message: string) => void): void {
  const at = (message: string): void => report(`"${path}": ${message}`);
  const keys = Object.keys(operand);
  if (keys.length === 0) {
    at('an empty operator object; use a scalar, a list, {min, max}, {not} or {exists}');
    return;
  }
  const known = ['min', 'max', 'not', 'exists'];
  const unknown = keys.filter((key) => !known.includes(key));
  if (unknown.length > 0) {
    at(`unsupported operator ${unknown.map((key) => `"${key}"`).join(', ')}; the operators are min, max, not and exists`);
    return;
  }
  const bounds = keys.filter((key) => key === 'min' || key === 'max');
  if (bounds.length > 0) {
    if (keys.length !== bounds.length) {
      at('the operators min/max, not and exists cannot be combined in one operand');
      return;
    }
    if (kind !== 'count') {
      at(`operators "min" and "max" apply to numeric leaves only, and this leaf takes ${LEAF_EXPECTATION[kind]}`);
      return;
    }
    for (const bound of bounds) {
      const value = operand[bound];
      if (typeof value !== 'number' || !Number.isFinite(value)) at(`operator "${bound}" needs a finite number, not ${describe(value)}`);
    }
    const { min, max } = operand;
    if (typeof min === 'number' && typeof max === 'number' && Number.isFinite(min) && Number.isFinite(max) && min > max) {
      at(`operator "min" (${min}) is above "max" (${max})`);
    }
    return;
  }
  if (keys.length !== 1) {
    at('the operators not and exists cannot be combined in one operand');
  } else if (keys[0] === 'not') {
    const value = operand.not;
    if (scalarType(value) === undefined) at('operator "not" takes one scalar');
    else { const problem = misfit(kind, value); if (problem !== undefined) at(`operator "not": ${problem}`); }
  } else if (typeof operand.exists !== 'boolean') {
    at(`operator "exists" takes true or false, not ${describe(operand.exists)}`);
  }
}

/** Checks one `when` mapping; `depth` counts the logical levels (`any`, `all`, `not`) above it. */
function checkWhen(when: unknown, depth: number, where: string, report: (message: string) => void): void {
  if (!isMapping(when)) {
    report(`${where}: a condition must be a mapping of leaves to operands`);
    return;
  }
  for (const [key, operand] of Object.entries(when)) {
    if (key === 'any' || key === 'all' || key === 'not') {
      if (depth >= MAX_WHEN_DEPTH) {
        report(`${where}: "${key}" nests deeper than ${MAX_WHEN_DEPTH} logical levels below the rule's when`);
      } else if (key === 'not') {
        checkWhen(operand, depth + 1, `${where} > not`, report);
      } else if (!Array.isArray(operand) || operand.length === 0) {
        report(`${where}: operator "${key}" takes a non-empty list of conditions`);
      } else {
        operand.forEach((entry, index) => checkWhen(entry, depth + 1, `${where} > ${key}[${index}]`, report));
      }
      continue;
    }
    const leaf = leafKind(key);
    if ('problem' in leaf) report(`${where}: path "${key}" ${leaf.problem}`);
    else checkOperand(key, leaf.kind, operand, (message) => report(`${where}: ${message}`));
  }
}

let schemaValidator: ValidateFunction | undefined;
/** The compiled model-policy/v1 schema of the sdlc root this module belongs to. */
function validator(): ValidateFunction {
  schemaValidator ??= new Ajv2020({ strict: false, validateFormats: false, allErrors: true })
    .compile(JSON.parse(readFileSync(resolve(packageRoot, MODEL_POLICY_SCHEMA_PATH), 'utf8')) as object);
  return schemaValidator;
}

/** `roles.planner.rules[0].model` for the JSON pointer `/roles/planner/rules/0/model`. */
function dotted(pointer: string): string {
  let result = '';
  for (const segment of pointer.split('/').slice(1).map((part) => part.replaceAll('~1', '/').replaceAll('~0', '~'))) {
    result += /^[0-9]+$/u.test(segment) ? `[${segment}]` : `${result === '' ? '' : '.'}${segment}`;
  }
  return result;
}

function schemaProblem(error: ErrorObject): string {
  const path = dotted(error.instancePath);
  const join = (key: string): string => (path === '' ? key : `${path}.${key}`);
  switch (error.keyword) {
    case 'required': return `${join(String((error.params as { missingProperty: string }).missingProperty))} is required`;
    case 'additionalProperties': return `${join(String((error.params as { additionalProperty: string }).additionalProperty))} is not a key of the contract`;
    case 'const': return `${path || 'the document'} must be ${describe((error.params as { allowedValue: unknown }).allowedValue)}`;
    case 'enum': return `${path || 'the document'} must be one of ${(error.params as { allowedValues: unknown[] }).allowedValues.map(describe).join(', ')}`;
    default: return `${path || 'the document'} ${error.message ?? 'is invalid'}`;
  }
}

/** The index of the rule an error under `/roles/<role>/rules/<index>` belongs to, or undefined. */
function ruleOf(pointer: string): string | undefined {
  return /^\/roles\/(?:planner|implementer)\/rules\/[0-9]+/u.exec(pointer)?.[0];
}

/** Whether the pointer is the `when` of a rule or below it. */
function isWhen(pointer: string): boolean {
  return /^\/roles\/(?:planner|implementer)\/rules\/[0-9]+\/when(?:\/|$)/u.test(pointer);
}

/** The problems of a parsed front matter: the schema, then rule names and every `when`, then the timeout bound. */
function documentProblems(value: unknown, options: ParseModelPolicyOptions): string[] {
  const problems: string[] = [];
  const named = (message: string): void => { problems.push(`${options.file}: ${message}`); };
  const validate = validator();
  const valid = validate(value);
  const schemaErrors = valid ? [] : [...(validate.errors ?? [])];

  // Semantic rules: rule names unique within a role, and every `when` checked at load time.
  const semantic = new Map<string, string[]>();
  const semanticFor = (rule: string): string[] => { const list = semantic.get(rule) ?? []; semantic.set(rule, list); return list; };
  const semanticOrder: string[] = [];
  const document = isMapping(value) ? value : {};
  const roles = isMapping(document.roles) ? document.roles : {};
  for (const role of ROLES) {
    const rules = isMapping(roles[role]) && Array.isArray((roles[role] as Record<string, unknown>).rules) ? (roles[role] as { rules: unknown[] }).rules : [];
    const seen = new Set<string>();
    rules.forEach((rule, index) => {
      if (!isMapping(rule)) return;
      const pointer = `/roles/${role}/rules/${index}`;
      const name = typeof rule.name === 'string' ? rule.name : undefined;
      const label = name === undefined ? `roles.${role}.rules[${index}]` : `rule "${name}" (roles.${role}.rules[${index}])`;
      if (name !== undefined) {
        if (seen.has(name)) { semanticFor(pointer).push(`${label}: the name "${name}" is already used by an earlier rule of ${role}`); semanticOrder.push(pointer); }
        seen.add(name);
      }
      if ('when' in rule && isMapping(rule.when)) {
        checkWhen(rule.when, 0, `${label}: when`, (message) => { semanticFor(`${pointer}/when`).push(message); semanticOrder.push(`${pointer}/when`); });
      }
    });
  }

  // The schema's errors under a `when` are reported by the semantic check, which names the rule and the path or operator.
  const reportedWhen = new Set([...semantic.keys()].filter((pointer) => pointer.endsWith('/when')));
  for (const error of schemaErrors) {
    if (isWhen(error.instancePath) && reportedWhen.has(`${ruleOf(error.instancePath)}/when`)) continue;
    const rule = ruleOf(error.instancePath);
    const ruleValue = rule === undefined ? undefined : rule.split('/').slice(2).reduce<unknown>((current, segment) => (current as Record<string, unknown> | undefined)?.[segment], document.roles ?? {} as unknown);
    const name = isMapping(ruleValue) && typeof ruleValue.name === 'string' ? ` (rule "${ruleValue.name}")` : '';
    named(`${schemaProblem(error)}${name}`);
  }
  for (const pointer of new Set(semanticOrder)) for (const message of semantic.get(pointer) ?? []) named(message);

  // The timeout bound of the policy's function (REQ_003): the configured maxTimeoutMs.
  const timeout = isMapping(document.function) ? document.function.timeoutMs : undefined;
  if (options.maxTimeoutMs !== undefined && typeof timeout === 'number' && Number.isInteger(timeout) && timeout > options.maxTimeoutMs) {
    named(`function.timeoutMs ${timeout} is above the configured modelFunction.maxTimeoutMs ${options.maxTimeoutMs}`);
  }
  return problems;
}

/** The front-matter text of `text`: between a first line `---` and the next `---` line; the body is never read. */
function frontMatterOf(text: string): { yaml: string } | { problem: string } {
  const lines = text.replace(/^﻿/u, '').split(/\r?\n/u);
  if (lines[0]?.trimEnd() !== '---') return { problem: 'has no front matter: the first line must be ---' };
  const closing = lines.findIndex((line, index) => index > 0 && line.trimEnd() === '---');
  if (closing < 0) return { problem: 'front matter is not closed: no --- line follows it' };
  return { yaml: lines.slice(1, closing).join('\n') };
}

/**
 * Parses and validates a model-policy file: the front matter with the `yaml` package (duplicate keys, tags, anchors and
 * aliases refused), the model-policy/v1 schema, rule names unique within a role, every `when` condition, and, when
 * `maxTimeoutMs` is given, the bound of `function.timeoutMs`. Returns the policy as written, or each problem, each
 * naming the file and the key, or the rule and the path or operator.
 */
export function parseModelPolicy(text: string, options: ParseModelPolicyOptions): ModelPolicyParse {
  const named = (message: string): string => `${options.file}: ${message}`;
  const front = frontMatterOf(text);
  if ('problem' in front) return { problems: [named(front.problem)] };
  const document = YAML.parseDocument(front.yaml, { uniqueKeys: true });
  const problems: string[] = [];
  for (const error of [...document.errors, ...document.warnings]) {
    // A duplicate key error carries the position of the repeated key, and its message does not name it.
    const key = error.code === 'DUPLICATE_KEY' ? (/^[^:\n]*/u.exec(front.yaml.slice(error.pos[0]))?.[0] ?? '').trim() : '';
    problems.push(named(`front matter is not valid YAML: ${error.message.split('\n')[0]?.replace(/ at line .*$/u, '')}${key === '' ? '' : `; the key "${key}" is repeated`} (line ${error.linePos?.[0].line ?? '?'} of the front matter)`));
  }
  YAML.visit(document, {
    Node(_key, node) {
      if (!YAML.isAlias(node) && typeof node.tag === 'string') problems.push(named(`front matter uses the YAML tag ${node.tag}; tags are not supported`));
      if (!YAML.isAlias(node) && typeof node.anchor === 'string') problems.push(named(`front matter uses the YAML anchor &${node.anchor}; anchors and aliases are not supported`));
    },
    Alias(_key, node) { problems.push(named(`front matter uses the YAML alias *${node.source}; anchors and aliases are not supported`)); },
  });
  if (problems.length > 0) return { problems };
  const value: unknown = document.toJS();
  if (!isMapping(value)) return { problems: [named('front matter must be a YAML mapping with the keys schema and roles')] };
  const found = documentProblems(value, options);
  return found.length > 0 ? { problems: found } : { policy: value as unknown as ModelPolicy, problems: [] };
}

/**
 * The built-in model policy: both roles without a default model, the rule that gives `haiku` for `routine` complexity
 * and `routine` level of effort, and the planner `upgrade` from the configured `planner.upgradeModel`. As in today's
 * dispatch, there is no upgrade when `upgradeModel` is the configured `planner.model`; `plannerModel` is compared only
 * and is never selected.
 */
export function builtInModelPolicy(upgradeModel: ModelAlias, plannerModel?: ModelAlias): ModelPolicy {
  const rule = (): ModelPolicyRule => ({ name: 'routine-by-score', when: { 'score.scores.complexity.level': 'routine', 'score.scores.levelOfEffort.level': 'routine' }, model: 'haiku' });
  return {
    schema: MODEL_POLICY_SCHEMA,
    roles: {
      planner: { default: null, ...(upgradeModel === plannerModel ? {} : { upgrade: upgradeModel }), rules: [rule()] },
      implementer: { default: null, rules: [rule()] },
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// The resolver
// ---------------------------------------------------------------------------------------------------------------------

const REPOSITORY_LOCATING_VARIABLES = ['GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR', 'GIT_CONFIG', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_PARAMETERS', 'GIT_DIR',
  'GIT_GRAFT_FILE', 'GIT_IMPLICIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_INTERNAL_SUPER_PREFIX', 'GIT_NAMESPACE', 'GIT_NO_REPLACE_OBJECTS',
  'GIT_OBJECT_DIRECTORY', 'GIT_PREFIX', 'GIT_REPLACE_REF_BASE', 'GIT_SHALLOW_FILE', 'GIT_WORK_TREE'];

function gitEnvironment(): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = { ...process.env };
  for (const name of REPOSITORY_LOCATING_VARIABLES) delete environment[name];
  environment.GIT_NO_LAZY_FETCH = '1';
  environment.GIT_LITERAL_PATHSPECS = '1';
  return environment;
}

/** Runs a read-only Git command in `directory`; undefined when it fails. */
function readGit(directory: string, args: readonly string[]): string | undefined {
  try {
    return execFileSync('git', ['-C', directory, ...args], { encoding: 'utf8', env: gitEnvironment(), stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 16 * 1024 * 1024 });
  } catch {
    return undefined;
  }
}

interface TreeEntry {
  readonly mode: string;
  readonly type: string;
  readonly sha: string;
}

/** The tree entry of exactly `path` at `commit` (a directory is listed itself, not its content), or undefined when there is none. */
function treeEntry(directory: string, commit: string, path: string): TreeEntry | undefined {
  const listed = readGit(directory, ['ls-tree', '-z', commit, '--', path]) ?? '';
  for (const record of listed.split('\0')) {
    const match = /^([0-7]{6}) (\w+) ([0-9a-f]{40,64})\t(.*)$/su.exec(record);
    if (match !== null && match[4] === path) return { mode: match[1]!, type: match[2]!, sha: match[3]! };
  }
  return undefined;
}

/** The reason a repository-relative path is not acceptable as written, or undefined. */
function relativePathProblem(path: string): string | undefined {
  if (path.length === 0) return 'is empty';
  if (path.includes('\0')) return 'contains a NUL character';
  if (isAbsolute(path)) return 'is an absolute path';
  const segments = path.split('/');
  if (segments.includes('..')) return 'has a ".." segment';
  if (segments.some((segment) => segment === '' || segment === '.')) return 'is not a normalized repository-relative path (no empty or "." segment)';
  return undefined;
}

type FileText = { readonly text: string } | { readonly problem: string };

/** The text of the regular file `path` tracked at `commit`, read with read-only Git object reads. */
function readTrackedFile(directory: string, commit: string, path: string): FileText {
  const segments = path.split('/');
  let blob: TreeEntry | undefined;
  for (let index = 0; index < segments.length; index += 1) {
    const prefix = segments.slice(0, index + 1).join('/');
    const entry = treeEntry(directory, commit, prefix);
    const last = index === segments.length - 1;
    if (entry === undefined) return { problem: last ? 'is not tracked at the primary-branch commit' : `is not tracked at the primary-branch commit (no entry for "${prefix}")` };
    if (entry.mode === '120000') return { problem: last ? 'is a symbolic link' : `passes through the symbolic link "${prefix}"` };
    if (!last && entry.type !== 'tree') return { problem: `is below "${prefix}", which is not a directory` };
    if (last && entry.type === 'tree') return { problem: 'is a directory, not a regular file' };
    if (last && entry.type === 'commit') return { problem: 'is a submodule, not a regular file' };
    if (last && entry.type !== 'blob') return { problem: 'is not a regular file' };
    blob = entry;
  }
  const text = blob === undefined ? undefined : readGit(directory, ['cat-file', 'blob', blob.sha]);
  return text === undefined ? { problem: 'could not be read at the primary-branch commit' } : { text };
}

/** The text of the regular file at the absolute `path`, with no symbolic link at it or at any ancestor. */
function readDiskFile(path: string): FileText {
  const segments = resolve(path).split(sep).filter((segment) => segment !== '');
  let current: string = sep;
  for (let index = 0; index < segments.length; index += 1) {
    current = current === sep ? `${sep}${segments[index]}` : `${current}${sep}${segments[index]}`;
    let info;
    try {
      info = lstatSync(current);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return { problem: code === 'ENOENT' || code === 'ENOTDIR' ? 'does not exist' : 'could not be inspected' };
    }
    const last = index === segments.length - 1;
    if (info.isSymbolicLink()) return { problem: last ? 'is a symbolic link' : `passes through the symbolic link "${current}"` };
    if (last && info.isDirectory()) return { problem: 'is a directory, not a regular file' };
    if (last && !info.isFile()) return { problem: 'is not a regular file' };
  }
  try {
    return { text: readFileSync(path, 'utf8') };
  } catch {
    return { problem: 'could not be read' };
  }
}

interface Candidate {
  readonly source: ModelPolicySource;
  /** The policy file as the setting names it. */
  readonly path: string;
  /** The layer file that holds the `modelPolicy` setting, or null for the conventional file. */
  readonly settingFile: string | null;
  /** Whether an absolute path is acceptable here. */
  readonly absoluteAllowed: boolean;
}

function readJsonObject(path: string | null): Record<string, unknown> | undefined {
  if (path === null) return undefined;
  try {
    const value: unknown = JSON.parse(readFileSync(path, 'utf8'));
    return isMapping(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Selects exactly one complete model policy for the repository at `options.repository`, source by source (never the
 * merged value of `modelPolicy`) in the order: the committed explicit setting (`modelPolicy` of `.sdlc/config.json`
 * on the primary branch), the committed conventional file `.sdlc/model-policy.md`, the per-user repository setting,
 * the user setting, the built-in policy. A policy is never merged with another. Every repository-relative file is read
 * from one primary-branch commit with read-only Git object reads, never from a planning or context branch, the index or
 * a working tree; an absolute path is accepted from the two user files only. The source that is selected and fails
 * (its path is refused, its file is missing, or its front matter is invalid) is a refusal, never a fall-through. The
 * module a policy's `function` names is neither read nor loaded. Synchronous, and it writes nothing.
 */
export function resolveModelPolicy(options: ResolveModelPolicyOptions): ModelPolicyResolution {
  const cfg = configuration();
  const report = cfg.resolveConfiguration({
    sdlcRoot: options.sdlcRoot ?? packageRoot,
    repository: options.repository,
    environment: options.environment ?? process.env,
    homeDirectory: options.homeDirectory,
    committed: true,
    locations: true,
    identity: (path: string) => { const { id, slug } = repositoryIdentitySync(path); return { id, slug }; },
  });
  if (report.config === undefined) return { ok: false, source: 'configuration', file: report.file ?? null, problems: report.problems };
  const config = report.config;
  const layerLocation = (name: string): string | null => report.layers.find((layer) => layer.layer === name && layer.present)?.location ?? null;

  // `modelPolicy` in the SDLC_CONFIG layer is not a source.
  const environmentFile = layerLocation('environment');
  if (environmentFile !== null && readJsonObject(environmentFile)?.modelPolicy !== undefined && readJsonObject(environmentFile)?.modelPolicy !== null) {
    return { ok: false, source: 'environment', file: environmentFile, problems: [`${environmentFile}: modelPolicy is not accepted in the SDLC_CONFIG layer; set it in .sdlc/config.json, the per-user repository file or the user file`] };
  }

  const primary = cfg.primaryBranchOf(options.repository);
  const commit = primary === undefined ? undefined : readGit(options.repository, ['rev-parse', '--verify', '--quiet', `refs/heads/${primary}^{commit}`])?.trim();
  const modelFunction = { timeoutMs: config.modelFunction.timeoutMs as number, maxTimeoutMs: config.modelFunction.maxTimeoutMs as number };
  const refuse = (source: ModelPolicySource, file: string | null, problems: string[]): ModelPolicyRefusal => ({ ok: false, source, file, problems });

  // The candidates, in order; a source is a candidate only when it names a policy.
  const candidates: Candidate[] = [];
  const committedLayer = layerLocation('repository');
  if (commit !== undefined) {
    const blob = readTrackedFile(options.repository, commit, COMMITTED_CONFIG_PATH);
    if ('text' in blob) {
      let setting: unknown;
      try { setting = (JSON.parse(blob.text) as Record<string, unknown>).modelPolicy; } catch { setting = undefined; }
      if (typeof setting === 'string') candidates.push({ source: 'committed-explicit', path: setting, settingFile: committedLayer ?? `${primary}:${COMMITTED_CONFIG_PATH}`, absoluteAllowed: false });
    }
    if (treeEntry(options.repository, commit, CONVENTIONAL_POLICY_PATH) !== undefined) {
      candidates.push({ source: 'committed-conventional', path: CONVENTIONAL_POLICY_PATH, settingFile: null, absoluteAllowed: false });
    }
  }
  for (const [source, layer] of [['user-repository', 'user-repository'], ['user', 'user']] as const) {
    const file = layerLocation(layer);
    const setting = readJsonObject(file)?.modelPolicy;
    if (file !== null && typeof setting === 'string') candidates.push({ source, path: setting, settingFile: file, absoluteAllowed: true });
  }

  // Every file comes from one commit: when the primary branch moved while the files were read, the resolution is refused.
  const finish = (result: ModelPolicyResolution): ModelPolicyResolution => {
    if (commit === undefined || primary === undefined) return result;
    const after = readGit(options.repository, ['rev-parse', '--verify', '--quiet', `refs/heads/${primary}^{commit}`])?.trim();
    if (after === commit) return result;
    return { ok: false, source: result.source, file: result.file, problems: [`the primary branch ${primary} moved while the policy was read; resolve again`] };
  };

  const selected = candidates[0];
  if (selected === undefined) {
    return finish({ ok: true, source: 'built-in', file: null, commit: null, settingFile: null, policy: builtInModelPolicy(config.planner.upgradeModel as ModelAlias, config.planner.model as ModelAlias), modelFunction });
  }

  const named = selected.settingFile ?? selected.path;
  const pathProblem = (reason: string): string => `${named}: modelPolicy "${selected.path}" ${reason}`;
  let content: FileText;
  let read: 'commit' | 'disk';
  if (isAbsolute(selected.path)) {
    if (!selected.absoluteAllowed) return finish(refuse(selected.source, selected.path, [pathProblem('is an absolute path, which the committed .sdlc/config.json does not accept; name a repository-relative path')]));
    if (selected.path.split('/').includes('..')) return finish(refuse(selected.source, selected.path, [pathProblem('has a ".." segment')]));
    read = 'disk';
    content = readDiskFile(selected.path);
  } else {
    const problem = relativePathProblem(selected.path);
    if (problem !== undefined) return finish(refuse(selected.source, selected.path, [pathProblem(problem)]));
    if (commit === undefined) return refuse(selected.source, selected.path, [pathProblem('is repository-relative, but the repository has no primary branch (master or main) to read it from')]);
    read = 'commit';
    content = readTrackedFile(options.repository, commit, selected.path);
  }
  if ('problem' in content) {
    return finish(refuse(selected.source, selected.path, [selected.settingFile === null ? `${selected.path}: ${content.problem}` : pathProblem(content.problem)]));
  }
  const parsed = parseModelPolicy(content.text, { file: selected.path, maxTimeoutMs: modelFunction.maxTimeoutMs });
  if (parsed.policy === undefined) return finish(refuse(selected.source, selected.path, [...parsed.problems]));
  return finish({ ok: true, source: selected.source, file: selected.path, commit: read === 'commit' && commit !== undefined ? commit : null, settingFile: selected.settingFile, policy: parsed.policy, modelFunction });
}
