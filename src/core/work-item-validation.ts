import { AsyncLocalStorage } from 'node:async_hooks';
import { execFile } from 'node:child_process';
import { chmod, cp, lstat, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { accessSync, constants, existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { delimiter, extname, isAbsolute, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { format, promisify } from 'node:util';
import type { Ajv2020, AnySchemaObject, ValidateFunction } from 'ajv/dist/2020.js';
import type { CachedRegistrySchemaFileSystem } from '../vendor/schema-validate/core/schema/cached-registry-schema-resolver.js';
import type { SchemaResolver } from '../vendor/schema-validate/core/schema/resolver-contract.js';
import { discoverTasks, DiscoveryError, type TaskSummary } from './discovery.js';
import { validateReference } from './reference.js';
import { isPendingResolution, resolveReference, type TaskContext } from './reference-resolution.js';
import { isTaskOwnedId, isTaskOwnedLocalId, taskOwnedId } from './identifier.js';
import { validateBranchContext } from './branch-validation.js';
import { buildDependencyGraph } from './dependency-graph.js';
import type { RepositoryRegistry } from './foreign-work-items.js';
import { validateWorkItemDependencies } from './work-item-dependencies.js';
import { amendsRefPaths, validateAmendmentLinks } from './work-item-amendments.js';
import { isPlainObject, missingOverrides } from './work-item-overrides.js';
import { parseRequestDocument } from './work-item-request.js';
import { parseYaml } from './yaml-source.js';

export const WORK_ITEM_VALIDATION_SCHEMA = 'https://schemas.handschuh.dev/sdlc/work-item-validation/v2';

export interface WorkItemObjectValidation {
  readonly path: string;
  readonly schema: 'sdlc/stat/v1';
  readonly repositoryPath: string;
  readonly fullPath: string;
  readonly tracked: boolean;
  readonly objectKind: 'file';
  readonly ref: string | null;
  readonly objectType: 'work-item' | 'task';
  readonly objectSchemaPath: string | null;
  readonly taskUid?: string;
  readonly valid: boolean;
  readonly findings: readonly string[];
  readonly schemaFindings?: readonly string[];
  readonly referenceFindings?: readonly ReferenceFinding[];
  readonly remediation?: readonly string[];
  readonly identifierFindings?: readonly IdentifierFinding[];
}

export interface ReferenceFinding {
  readonly path: string;
  readonly value: string;
  readonly category: 'syntax' | 'target' | 'context' | 'parse' | 'pending';
  readonly syntaxValid: boolean;
  readonly resolved: boolean;
  readonly reason: string;
  readonly remediation: string;
}

export interface IdentifierFinding {
  readonly path: string;
  readonly category: 'task-owned';
  readonly value: string;
  readonly requiredForm: string;
  readonly reason: string;
  readonly remediation: string;
}

export interface WorkItemValidationReport {
  readonly schema: typeof WORK_ITEM_VALIDATION_SCHEMA;
  readonly workItemId: string;
  readonly valid: boolean;
  readonly objectCount: number;
  readonly validObjectCount: number;
  readonly invalidObjectCount: number;
  readonly objects: readonly WorkItemObjectValidation[];
  readonly findings: readonly string[];
  readonly identifierFindings?: readonly IdentifierFinding[];
  readonly scope?: 'work-item' | 'task';
  readonly taskUid?: string;
  readonly referenceCount?: number;
  readonly validReferenceCount?: number;
  readonly invalidReferenceCount?: number;
  readonly unresolvedReferenceCount?: number;
  readonly pendingReferenceCount?: number;
  readonly references?: readonly ReferenceFinding[];
  readonly branch: {
    readonly currentBranch: string | null;
    readonly detachedHead: boolean;
    readonly mergeTargetBranch: string | null;
    readonly contextBranch: string | null;
    readonly mergeTargetLocal: boolean;
    readonly mergeTargetRemote: boolean;
    readonly remotes: readonly string[];
  };
  readonly delivery: {
    readonly primaryBranch: string | null;
    readonly tagRequired: boolean;
    readonly expectedVersion?: string | null;
    readonly findings: readonly string[];
  };
}

const execFileAsync = promisify(execFile);
const WORK_ITEM_ID = /^[A-Z]{1,10}-[0-9]+$/u;
const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

/** The launcher of the schema validator that ships in this package (src/vendor/schema-validate), found from the package root. */
const bundledValidator = join(packageRoot, 'bin', 'schema-validate.js');

/** The validator executable: `SDLC_SCHEMA_VALIDATE` when set, otherwise the package's own launcher; PATH is never searched. */
function validatorExecutable(): string {
  return process.env.SDLC_SCHEMA_VALIDATE || bundledValidator;
}

/** The process that runs `executable`: the package's own launcher runs under the Node.js that runs this code. */
function validatorCommand(executable: string): { readonly file: string; readonly args: readonly string[] } {
  return executable === bundledValidator ? { file: process.execPath, args: [bundledValidator] } : { file: executable, args: [] };
}

function taskSchemaPath(schemaUri: string): string {
  const match = /^https:\/\/schemas\.handschuh\.dev\/sdlc\/(task-[a-z0-9-]+)\/v([1-9][0-9]*)$/u.exec(schemaUri);
  if (!match) throw new DiscoveryError(`Unsupported task schema URI: ${schemaUri}`);
  const type = match[1]!;
  return `sdlc-${type}/v${match[2]}/sdlc-${type}.schema.json`;
}

interface TaskLifecyclePolicy {
  readonly statusProperty: string;
  readonly resultProperty: string;
  readonly initialStatuses: readonly string[];
  readonly statuses: Readonly<Record<string, {
    readonly kind?: string;
    readonly result?: string;
    readonly resultPresence?: 'empty-only' | 'partial' | 'required';
    readonly allowedResultPaths?: readonly string[];
    readonly requiredResultPaths?: readonly string[];
    readonly forbiddenResultPaths?: readonly string[];
  }>>;
  readonly transitions: Readonly<Record<string, readonly string[]>>;
}

function readTaskLifecyclePolicy(schemaRoot: string, schemaPath: string): TaskLifecyclePolicy {
  const document = JSON.parse(readFileSync(join(schemaRoot, schemaPath), 'utf8')) as Record<string, unknown>;
  const policy = document['x-sdlc-task-lifecycle'] as TaskLifecyclePolicy | undefined;
  const statuses = document.properties && typeof document.properties === 'object'
    ? (document.properties as Record<string, { readonly enum?: readonly string[] }>).status?.enum
    : undefined;
  if (!policy || policy.statusProperty !== '/status' || policy.resultProperty !== '/result' || !policy.initialStatuses?.length || !policy.statuses || typeof policy.statuses !== 'object' || !policy.transitions || typeof policy.transitions !== 'object') {
    throw new DiscoveryError(`Invalid x-sdlc-task-lifecycle metadata: ${schemaPath}`);
  }
  const statusNames = new Set(statuses ?? []);
  const policyNames = Object.keys(policy.statuses);
  if (!statuses || statusNames.size !== policyNames.length || policyNames.some((status) => !statusNames.has(status))) {
    throw new DiscoveryError(`Lifecycle metadata statuses do not match the task schema enum: ${schemaPath}`);
  }
  if (policy.initialStatuses.some((status) => !statusNames.has(status))) {
    throw new DiscoveryError(`Lifecycle metadata initialStatuses contains an undeclared status: ${schemaPath}`);
  }
  if (Object.keys(policy.transitions).some((status) => !statusNames.has(status)) || policyNames.some((status) => !(status in policy.transitions))) {
    throw new DiscoveryError(`Lifecycle metadata transitions do not match the task schema statuses: ${schemaPath}`);
  }
  const resultPaths = new Set(lifecycleResultFields(schemaRoot, schemaPath).map((field) => `/result/${field}`));
  for (const [status, entry] of Object.entries(policy.statuses)) {
    if (!entry.kind || !entry.resultPresence || !['empty-only', 'partial', 'required'].includes(entry.resultPresence)) {
      throw new DiscoveryError(`Invalid lifecycle status policy for ${status}: ${schemaPath}`);
    }
    const allowed = entry.allowedResultPaths ?? [];
    const required = entry.requiredResultPaths ?? [];
    const forbidden = entry.forbiddenResultPaths ?? [];
    if ([...allowed, ...required, ...forbidden].some((path) => !resultPaths.has(path))) {
      throw new DiscoveryError(`Lifecycle metadata result paths do not match the task result schema: ${schemaPath} (${status})`);
    }
    if (required.some((path) => !allowed.includes(path)) || forbidden.some((path) => allowed.includes(path) || required.includes(path))) {
      throw new DiscoveryError(`Lifecycle result paths overlap or are not allowed: ${schemaPath} (${status})`);
    }
    if (policy.transitions[status]!.some((target) => !statusNames.has(target) || target === status)) {
      throw new DiscoveryError(`Lifecycle metadata contains an invalid transition from ${status}: ${schemaPath}`);
    }
  }
  return policy;
}

function pointerValue(value: unknown, pointer: string): { readonly found: boolean; readonly value?: unknown } {
  if (pointer === '') return { found: true, value };
  if (!pointer.startsWith('/')) return { found: false };
  let current: unknown = value;
  for (const rawSegment of pointer.slice(1).split('/')) {
    const segment = rawSegment.replaceAll('~1', '/').replaceAll('~0', '~');
    if (!current || typeof current !== 'object' || !(segment in (current as Record<string, unknown>))) return { found: false };
    current = (current as Record<string, unknown>)[segment];
  }
  return { found: true, value: current };
}

type LifecycleSchema = {
  readonly $ref?: string;
  readonly properties?: Readonly<Record<string, unknown>>;
  readonly oneOf?: readonly LifecycleSchema[];
};

function lifecycleResultFields(schemaRoot: string, schemaPath: string): readonly string[] {
  const document = JSON.parse(readFileSync(join(schemaRoot, schemaPath), 'utf8')) as {
    readonly properties?: Readonly<Record<string, LifecycleSchema>>;
    readonly $defs?: Readonly<Record<string, LifecycleSchema>>;
  };
  const result = document.properties?.result;
  const alternatives = result?.oneOf ?? (result ? [result] : []);
  return [...new Set(alternatives.flatMap((alternative) => {
    const definitionName = alternative.$ref?.split('/').at(-1);
    const resultDefinition = definitionName ? document.$defs?.[definitionName] : alternative;
    return Object.keys(resultDefinition?.properties ?? {});
  }))];
}

function lifecycleResultObject(payload: Record<string, unknown>, resultProperty: string): { readonly present: boolean; readonly value: unknown } {
  const result = pointerValue(payload, resultProperty);
  return { present: result.found && result.value !== null && result.value !== undefined, value: result.value };
}

export function validateTaskLifecycleTransition(
  schemaRoot: string,
  schemaPath: string,
  previousStatus: string | null,
  payload: Record<string, unknown>,
): string[] {
  let policy: TaskLifecyclePolicy;
  try {
    policy = readTaskLifecyclePolicy(schemaRoot, schemaPath);
  } catch (error) {
    return [error instanceof Error ? error.message : `Invalid x-sdlc-task-lifecycle metadata: ${schemaPath}`];
  }
  const statusResult = pointerValue(payload, policy.statusProperty);
  if (!statusResult.found || typeof statusResult.value !== 'string') return [`Task payload is missing lifecycle status at ${policy.statusProperty}: ${schemaPath}`];
  const status = statusResult.value;
  const entry = policy.statuses[status];
  if (!entry) return [`Task lifecycle status is not declared by ${schemaPath}: ${status}`];
  const findings: string[] = [];
  if (previousStatus === null) {
    if (!policy.initialStatuses.includes(status)) findings.push(`Task lifecycle status ${status} is not an initial status in ${schemaPath}.`);
  } else if (!policy.statuses[previousStatus]) {
    findings.push(`Previous task lifecycle status is not declared by ${schemaPath}: ${previousStatus}`);
  } else if (previousStatus !== status && !policy.transitions[previousStatus]!.includes(status)) {
    findings.push(`Invalid task lifecycle transition in ${schemaPath}: ${previousStatus} -> ${status}.`);
  }
  const result = lifecycleResultObject(payload, policy.resultProperty);
  const resultObject = result.value && typeof result.value === 'object' && !Array.isArray(result.value)
    ? result.value as Record<string, unknown>
    : undefined;
  const populatedResultFields = resultObject ? Object.keys(resultObject) : [];
  const allowed = new Set(entry.allowedResultPaths ?? []);
  const required = new Set(entry.requiredResultPaths ?? []);
  const forbidden = new Set(entry.forbiddenResultPaths ?? []);
  if (entry.resultPresence === 'empty-only' && populatedResultFields.length > 0) {
    findings.push(`Lifecycle status ${status} permits only an omitted, null, or empty result in ${schemaPath}.`);
  }
  if (entry.resultPresence === 'required' && !resultObject) {
    findings.push(`Lifecycle status ${status} requires a result object in ${schemaPath}.`);
  }
  for (const field of populatedResultFields) {
    const path = `${policy.resultProperty}/${field}`;
    if (!allowed.has(path)) findings.push(`Lifecycle status ${status} does not allow ${path} in ${schemaPath}.`);
  }
  for (const forbiddenPath of forbidden) {
    if (pointerValue(payload, forbiddenPath).found) findings.push(`Lifecycle status ${status} forbids ${forbiddenPath} in ${schemaPath}.`);
  }
  for (const requiredPath of required) {
    const result = pointerValue(payload, requiredPath);
    if (!result.found || result.value === null || result.value === undefined) findings.push(`Lifecycle status ${statusResult.value} requires ${requiredPath} in ${schemaPath}.`);
  }
  return findings;
}

function lifecycleFindings(schemaRoot: string, schemaPath: string, payload: Record<string, unknown>): string[] {
  return validateTaskLifecycleTransition(schemaRoot, schemaPath, null, payload).filter((finding) => !finding.includes('is not an initial status'));
}

async function validateTaskPayload(
  schemaRoot: string,
  schemaPath: string,
  documentPath: string,
  cwd: string,
  payload: Record<string, unknown>,
  temporaryDirectory: string,
  taskUid: string,
): Promise<string[]> {
  const policy = readTaskLifecyclePolicy(join(schemaRoot, 'schemas'), schemaPath);
  const lifecycleStatus = pointerValue(payload, policy.statusProperty).value;
  const statusPolicy = typeof lifecycleStatus === 'string' ? policy.statuses[lifecycleStatus] : undefined;
  if (statusPolicy?.result !== 'optional') return validateDocument(join(schemaRoot, 'schemas'), schemaPath, documentPath, cwd);

  const schemasDirectory = join(schemaRoot, 'schemas');
  const relaxed = relaxedTaskSchema(await readFile(join(schemasDirectory, schemaPath), 'utf8'));
  const inProcess = await validateDocumentInProcess(schemasDirectory, join(schemasDirectory, schemaPath), documentPath, cwd, validatorEnvironment(documentPath), relaxed);
  if (inProcess) return inProcess;

  const relaxedRegistry = join(temporaryDirectory, `${taskUid}-schemas`);
  await cp(schemasDirectory, relaxedRegistry, { recursive: true });
  await makeOwnerWritable(relaxedRegistry);
  await writeFile(join(relaxedRegistry, schemaPath), relaxed);
  return validateDocument(relaxedRegistry, schemaPath, documentPath, cwd);
}

/**
 * Makes every directory and file below `path`, and `path` itself, readable and writable by the owner. A copy keeps the
 * modes of the registry it was copied from, so a read-only registry (an installed bundle's, for one) would make the
 * rewrite of the relaxed schema fail, and the temporary directory that holds the copy could not be removed afterwards.
 */
async function makeOwnerWritable(path: string): Promise<void> {
  const info = await lstat(path);
  if (info.isDirectory()) {
    await chmod(path, (info.mode & 0o777) | 0o700);
    for (const entry of await readdir(path)) await makeOwnerWritable(join(path, entry));
  } else if (info.isFile()) {
    await chmod(path, (info.mode & 0o777) | 0o600);
  }
}

/** The text of a task schema that does not require `result` and accepts any value for it. */
function relaxedTaskSchema(source: string): string {
  const schema = JSON.parse(source) as { required?: string[]; properties?: Record<string, unknown> };
  schema.required = (schema.required ?? []).filter((property) => property !== 'result');
  schema.properties = { ...(schema.properties ?? {}), result: {} };
  return JSON.stringify(schema, null, 2);
}

/** The result of validating one instance. */
interface ValidationReport {
  readonly valid: boolean;
  readonly errors: readonly { readonly instancePath: string; readonly keyword: string; readonly message: string }[];
}

/** The part of the schema-validate package's public API that validates one instance the way its CLI does. */
interface SchemaValidatePackage {
  readonly SchemaRegistryConfiguration: new (options: {
    readonly cwd: string;
    readonly homeDirectory: string;
    readonly environment: Readonly<Record<string, string | undefined>>;
  }) => { list(selection: 'all'): Promise<readonly { readonly directory: string }[]> };
  readonly CachedRegistrySchemaResolver: new (options: { readonly registryConfiguration: unknown; readonly fileSystem?: CachedRegistrySchemaFileSystem }) => unknown;
  readonly SchemaInstanceValidator: new (options: { readonly schemaResolver: unknown }) => {
    validateAsync(schema: unknown, instance: unknown, options: { readonly documentPath: string; readonly schemaRoots: readonly string[] }): Promise<ValidationReport>;
  };
}

/** Loaded schema-validate packages (the vendored one for the package's own launcher) by the real path of the validator executable; undefined when it cannot be used in process. */
const schemaValidatePackages = new Map<string, Promise<SchemaValidatePackage | undefined>>();

/** The file execFile would run for `executable`: a path is taken relative to cwd, a bare name is looked up on PATH. */
function executableFile(executable: string, cwd: string, environment: NodeJS.ProcessEnv): string | undefined {
  const candidates = executable.includes('/')
    ? [resolve(cwd, executable)]
    : (environment.PATH ?? '').split(delimiter).map((directory) => resolve(cwd, directory || '.', executable));
  for (const candidate of candidates) {
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return realpathSync(candidate);
    } catch {
      // Not an executable file; try the next candidate.
    }
  }
  return undefined;
}

function packageExport(entry: unknown): string | undefined {
  if (typeof entry === 'string') return entry;
  if (!entry || typeof entry !== 'object') return undefined;
  const conditions = entry as { readonly import?: unknown; readonly default?: unknown };
  return typeof conditions.import === 'string' ? conditions.import : typeof conditions.default === 'string' ? conditions.default : undefined;
}

/**
 * Load the schema-validate package whose CLI is `executableRealPath`, through its declared exports. Any other
 * executable (a wrapper, a stub, a different tool) yields undefined, and the validator then runs as a process.
 */
async function loadSchemaValidatePackage(executableRealPath: string): Promise<SchemaValidatePackage | undefined> {
  if (executableRealPath === bundledValidator || (existsSync(bundledValidator) && realpathSync(bundledValidator) === executableRealPath)) {
    const index = await import('../vendor/schema-validate/index.js');
    const registry = await import('../vendor/schema-validate/core/schema/registry.js');
    return {
      SchemaRegistryConfiguration: registry.SchemaRegistryConfiguration,
      CachedRegistrySchemaResolver: index.CachedRegistrySchemaResolver,
      SchemaInstanceValidator: index.SchemaInstanceValidator,
    } as unknown as SchemaValidatePackage;
  }
  let directory = dirname(executableRealPath);
  while (!existsSync(join(directory, 'package.json'))) {
    if (dirname(directory) === directory) return undefined;
    directory = dirname(directory);
  }
  const manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8')) as {
    readonly name?: unknown;
    readonly bin?: unknown;
    readonly exports?: Readonly<Record<string, unknown>>;
  };
  const bin = typeof manifest.bin === 'string' ? manifest.bin : (manifest.bin as Readonly<Record<string, unknown>> | undefined)?.['schema-validate'];
  if (manifest.name !== 'schema-validate' || typeof bin !== 'string' || realpathSync(resolve(directory, bin)) !== executableRealPath) return undefined;
  const indexExport = packageExport(manifest.exports?.['.']);
  const registryExport = packageExport(manifest.exports?.['./registry']);
  if (!indexExport || !registryExport) return undefined;
  const index = await import(pathToFileURL(resolve(directory, indexExport)).href) as Partial<SchemaValidatePackage>;
  const registry = await import(pathToFileURL(resolve(directory, registryExport)).href) as Partial<SchemaValidatePackage>;
  const loaded = {
    SchemaRegistryConfiguration: registry.SchemaRegistryConfiguration,
    CachedRegistrySchemaResolver: index.CachedRegistrySchemaResolver,
    SchemaInstanceValidator: index.SchemaInstanceValidator,
  };
  return Object.values(loaded).every((value) => typeof value === 'function') ? loaded as SchemaValidatePackage : undefined;
}

/** Console output written by the in-process validator, by the stream the CLI process would have written it to. */
interface ValidatorOutput {
  stdout: string;
  stderr: string;
}

const validatorOutput = new AsyncLocalStorage<ValidatorOutput>();
const VALIDATOR_CONSOLE_STREAMS = { log: 'stdout', info: 'stdout', debug: 'stdout', warn: 'stderr', error: 'stderr' } as const;
const capturesValidatorOutput = Symbol('captures schema-validate output');

/**
 * Make the current console's output methods record what is written inside a validatorOutput context (for example
 * Ajv's `unknown format ... ignored` warnings) instead of printing it, as the CLI process's own streams did. Outside
 * such a context every method passes its arguments to the method it wraps unchanged. Idempotent per console method.
 */
function captureValidatorConsoleOutput(): void {
  const target = console as unknown as Record<string, ((...args: unknown[]) => void) & { [capturesValidatorOutput]?: true }>;
  for (const [method, stream] of Object.entries(VALIDATOR_CONSOLE_STREAMS)) {
    const wrapped = target[method];
    if (typeof wrapped !== 'function' || wrapped[capturesValidatorOutput]) continue;
    const wrapper = Object.assign(function (this: unknown, ...args: unknown[]): void {
      const output = validatorOutput.getStore();
      if (output) output[stream] += `${format(...args)}\n`;
      else wrapped.apply(this, args);
    }, { [capturesValidatorOutput]: true as const });
    target[method] = wrapper;
  }
}

/** A compiled schema of the package's own validator, with what compiling it wrote to the console. */
interface CompiledSchema {
  readonly fingerprint: string;
  readonly compileOutput: ValidatorOutput;
  readonly validate: ValidateFunction;
}

/** Compiled schemas by schema file, registry roots and relaxed text, least recently used first. */
const compiledSchemas = new Map<string, CompiledSchema>();
const COMPILED_SCHEMA_LIMIT = 32;

/**
 * The identity of every file and directory below the registry roots: inode, size, and the nanosecond modification and
 * change times. Any change to a registry gives another fingerprint, so a compiled schema is never used for schemas
 * other than the ones it was compiled from.
 */
function registryFingerprint(roots: readonly string[]): string {
  const entries: string[] = [];
  const visit = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (entry.isFile() && entry.name.endsWith('.json')) {
        const stats = lstatSync(path, { bigint: true });
        entries.push(`${path}\0${stats.ino}\0${stats.size}\0${stats.mtimeNs}\0${stats.ctimeNs}`);
      }
    }
  };
  for (const root of new Set(roots)) visit(root);
  return entries.sort().join('\n');
}

/**
 * Validate `document` with the package's own validator, compiling `schemaFile` only when no compiled schema of the same
 * file, registry roots and registry content exists. `relaxed`, when given, is the text used for `schemaFile` in place of
 * its content. A schema that does not compile is not kept.
 */
async function validateWithCompiledSchema(
  schemaValidate: SchemaValidatePackage,
  registryConfiguration: unknown,
  schemaFile: string,
  schemaRoots: readonly string[],
  document: unknown,
  output: ValidatorOutput,
  relaxed: string | undefined,
): Promise<ValidationReport> {
  const key = [schemaFile, ...schemaRoots, relaxed ?? ''].join('\0');
  const fingerprint = registryFingerprint([dirname(schemaFile), ...schemaRoots]);
  let compiled = compiledSchemas.get(key);
  compiledSchemas.delete(key);
  if (compiled?.fingerprint !== fingerprint) {
    const schema = JSON.parse(relaxed ?? await readFile(schemaFile, 'utf8')) as unknown;
    const overlay = relaxed === undefined ? {} : { fileSystem: registryFileSystem(schemaFile, relaxed) };
    const resolver = new schemaValidate.CachedRegistrySchemaResolver({ registryConfiguration, ...overlay }) as SchemaResolver;
    let ajv: Parameters<SchemaResolver['register']>[0] | undefined;
    const schemaResolver = {
      register: (instance: Parameters<SchemaResolver['register']>[0], context: Parameters<SchemaResolver['register']>[1]) => {
        ajv = instance;
        return resolver.register(instance, context);
      },
      createLoadSchema: (context: Parameters<SchemaResolver['createLoadSchema']>[0]) => resolver.createLoadSchema(context),
    };
    const report = await new schemaValidate.SchemaInstanceValidator({ schemaResolver }).validateAsync(schema, document, { documentPath: schemaFile, schemaRoots });
    // Ajv returns the function it compiled for the same schema object; a schema that failed to compile throws again.
    let validate: ValidateFunction;
    try {
      validate = (ajv as unknown as Ajv2020).compile(schema as AnySchemaObject);
    } catch {
      return report;
    }
    compiledSchemas.set(key, { fingerprint, compileOutput: { ...output }, validate });
    if (compiledSchemas.size > COMPILED_SCHEMA_LIMIT) compiledSchemas.delete(compiledSchemas.keys().next().value!);
    return report;
  }
  compiledSchemas.set(key, compiled);
  output.stdout += compiled.compileOutput.stdout;
  output.stderr += compiled.compileOutput.stderr;
  if (compiled.validate(document)) return { valid: true, errors: [] };
  return {
    valid: false,
    errors: (compiled.validate.errors ?? []).map((error) => ({ instancePath: error.instancePath || '$', keyword: error.keyword, message: error.message ?? 'is invalid' })),
  };
}

/** The file system of a schema resolver that reads `text` for `schemaFile` and every other file from disk. */
function registryFileSystem(schemaFile: string, text: string): CachedRegistrySchemaFileSystem {
  return {
    readFileSync: (path) => path === schemaFile ? text : readFileSync(path, 'utf8'),
    readFile: async (path) => path === schemaFile ? text : readFile(path, 'utf8'),
    readdirSync: (path) => readdirSync(path, { withFileTypes: true }),
    readdir: (path) => readdir(path, { withFileTypes: true }),
    realpathSync: (path) => realpathSync(path),
    realpath: (path) => realpath(path),
  };
}

/**
 * Validate one document in this process with the schema-validate package that the selected validator executable
 * belongs to, reproducing what its `--root --schema --document` command does in a process started with `cwd` and
 * `environment`: the registry locations it reads (app under cwd, home under HOME, env from SDLC_CONFIG) and its output, where anything the package writes to the console
 * comes before the `FAIL` report, standard output before standard error. Returns undefined, so that the
 * validator runs as a process instead, whenever the result could differ from the CLI's: the executable is not
 * that package's CLI, the package cannot be loaded, or a path, the registry, the schema, or the document is not
 * one the in-process route handles.
 */
async function validateDocumentInProcess(schemaRoot: string, schemaFile: string, documentPath: string, cwd: string, environment: NodeJS.ProcessEnv, relaxed?: string): Promise<string[] | undefined> {
  try {
    if (![schemaRoot, schemaFile, documentPath, cwd].every(isAbsolute) || extname(documentPath).toLowerCase() !== '.json') return undefined;
    // The package's own validator is the vendored code of this build, which needs no executable file to be loaded.
    const configured = validatorExecutable();
    const executable = configured === bundledValidator ? bundledValidator : executableFile(configured, cwd, environment);
    if (!executable || (relaxed !== undefined && executable !== bundledValidator)) return undefined;
    let loading = schemaValidatePackages.get(executable);
    if (!loading) {
      loading = loadSchemaValidatePackage(executable).catch(() => undefined);
      schemaValidatePackages.set(executable, loading);
    }
    const schemaValidate = await loading;
    if (!schemaValidate) return undefined;
    captureValidatorConsoleOutput();
    const output: ValidatorOutput = { stdout: '', stderr: '' };
    const report = await validatorOutput.run(output, async () => {
      const registryConfiguration = new schemaValidate.SchemaRegistryConfiguration({ cwd, homeDirectory: environment.HOME!, environment });
      const configured = await registryConfiguration.list('all');
      const registeredRoots = [...new Set(configured.map((entry) => entry.directory))];
      const schemaRoots = [schemaRoot, ...registeredRoots];
      const document = JSON.parse(await readFile(documentPath, 'utf8')) as unknown;
      if (executable === bundledValidator) return validateWithCompiledSchema(schemaValidate, registryConfiguration, schemaFile, schemaRoots, document, output, relaxed);
      const schema = JSON.parse(await readFile(schemaFile, 'utf8')) as unknown;
      const validator = new schemaValidate.SchemaInstanceValidator({ schemaResolver: new schemaValidate.CachedRegistrySchemaResolver({ registryConfiguration }) });
      return validator.validateAsync(schema, document, { documentPath: schemaFile, schemaRoots });
    });
    if (report.valid) return [];
    const failure = [`FAIL ${documentPath}`, ...report.errors.map((error) => `  ${error.instancePath} [${error.keyword}] ${error.message}`)].join('\n');
    return [`${output.stdout}${output.stderr}${failure}`.trim()];
  } catch {
    return undefined;
  }
}

/** The environment of a validator run: no SDLC_CONFIG, and a HOME beside the document that does not exist. */
function validatorEnvironment(documentPath: string): NodeJS.ProcessEnv {
  const environment = { ...process.env };
  delete environment.SDLC_CONFIG;
  environment.HOME = join(dirname(documentPath), '.schema-validate-home');
  return environment;
}

async function validateDocument(schemaRoot: string, schemaPath: string, documentPath: string, cwd: string): Promise<string[]> {
  const environment = validatorEnvironment(documentPath);
  const inProcess = await validateDocumentInProcess(schemaRoot, join(schemaRoot, schemaPath), documentPath, cwd, environment);
  if (inProcess) return inProcess;
  try {
    const command = validatorCommand(validatorExecutable());
    await execFileAsync(command.file, [...command.args, '--root', schemaRoot, '--schema', join(schemaRoot, schemaPath), '--document', documentPath], {
      cwd,
      env: environment,
      encoding: 'utf8',
    });
    return [];
  } catch (error) {
    const result = error as { stdout?: string; stderr?: string };
    const message = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim();
    return [message || `Schema validation failed: ${schemaPath}`];
  }
}

/**
 * Validate a JSON value against a schema in the package schema registry, returning the
 * validator's findings (empty when the value conforms).
 */
export async function validateAgainstSchema(schemaPath: string, value: unknown, schemaRoot = packageRoot): Promise<string[]> {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), 'sdlc-schema-document-'));
  try {
    const documentPath = await writeJson(temporaryDirectory, 'document.json', value);
    return await validateDocument(join(schemaRoot, 'schemas'), schemaPath, documentPath, temporaryDirectory);
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}

async function writeJson(directory: string, name: string, value: unknown): Promise<string> {
  const path = join(directory, name);
  await writeFile(path, JSON.stringify(value, null, 2));
  return path;
}

function looksLikeReference(value: string): boolean {
  return value.startsWith('#') || value.startsWith('sdlc://') || /^[A-Z]{1,10}-[0-9]+(?:-[0-9]{8})?(?:#|\|)/u.test(value);
}

function discoverIdentifierFindings(value: unknown, path: string, taskUid?: string): IdentifierFinding[] {
  if (!taskUid) return [];
  const findings: IdentifierFinding[] = [];
  const visit = (current: unknown, currentPath: string): void => {
    if (typeof current === 'string' && isTaskOwnedLocalId(current)) {
      findings.push({
        path: currentPath,
        category: 'task-owned',
        value: current,
        requiredForm: taskOwnedId(taskUid, current),
        reason: `Task-owned identifier ${current} is not repository-unique.`,
        remediation: `Replace ${current} with ${taskOwnedId(taskUid, current)} or run sdlc ref migrate-task-local-up for the containing task.`,
      });
      return;
    }
    if (Array.isArray(current)) {
      current.forEach((item, index) => visit(item, `${currentPath}[${index}]`));
      return;
    }
    if (current && typeof current === 'object') {
      Object.entries(current).forEach(([key, child]) => visit(child, `${currentPath}.${key}`));
    }
  };
  visit(value, path);
  return findings;
}

/** The only work-item.json path whose value is preserved request prose, never a reference. */
const WORK_ITEM_EXCLUDED_REFERENCE_PATHS: ReadonlySet<string> = new Set(['$.request.text']);

/**
 * The work-item.json paths the generic reference discovery skips: the request prose, and each root `dependsOn`
 * entry, whose references the dependency validation reports, and each `amends[].ref`, which the amendment link
 * validation reports, so each entry is listed once.
 */
function workItemExcludedReferencePaths(workItemObject: unknown): ReadonlySet<string> {
  const dependsOn = workItemObject && typeof workItemObject === 'object' && !Array.isArray(workItemObject)
    ? (workItemObject as Record<string, unknown>).dependsOn
    : undefined;
  // The `ref` of every `amends` entry is checked by validateAmendmentLinks, so each is reported once.
  const amends = amendsRefPaths(workItemObject);
  return new Set([
    ...WORK_ITEM_EXCLUDED_REFERENCE_PATHS,
    ...(Array.isArray(dependsOn) ? dependsOn.map((_entry, index) => `$.dependsOn[${index}]`) : []),
    ...amends,
  ]);
}

/**
 * Discover reference-like values below `path`. A value whose walker path equals one of `excludedPaths`
 * is skipped before any classification; the match is exact equality, never a key name or a content test.
 */
async function discoverReferenceFindings(repositoryRoot: string, schemaRoot: string, value: unknown, path: string, taskContext?: TaskContext, excludedPaths: ReadonlySet<string> = new Set()): Promise<ReferenceFinding[]> {
  const findings: ReferenceFinding[] = [];
  const visit = async (current: unknown, currentPath: string): Promise<void> => {
    if (excludedPaths.has(currentPath)) return;
    if (typeof current === 'string') {
      const field = currentPath.split('.').at(-1) ?? '';
      const referenceField = field === 'ref' || field === 'procedureRef' || field === 'taskRef' || field.endsWith('Refs') || field === 'reference' || field === 'referenceRef' || field === 'policyRef';
      if (!referenceField && !looksLikeReference(current)) return;
      const syntax = await validateReference(schemaRoot, current);
      if (!syntax.valid && !looksLikeReference(current)) return;
      if (!syntax.valid) {
        findings.push({
          path: currentPath,
          value: current,
          category: 'syntax',
          syntaxValid: false,
          resolved: false,
          reason: syntax.findings.join(' '),
          remediation: 'Replace this value with a reference accepted by a registered reference schema, or remove the reference marker if it is ordinary text.',
        });
        return;
      }
      const resolved = await resolveReference(repositoryRoot, schemaRoot, current, 1, taskContext);
      if (isPendingResolution(resolved)) {
        findings.push({
          path: currentPath,
          value: current,
          category: 'pending',
          syntaxValid: true,
          resolved: false,
          reason: resolved.findings.join(' '),
          remediation: 'No action required: the target is declared but its lifecycle status does not require it yet.',
        });
        return;
      }
      if (!resolved.valid) {
        const context = taskContext ? ` in ${taskContext.taskUid}` : '';
        findings.push({
          path: currentPath,
          value: current,
          category: current.startsWith('#') && !taskContext ? 'context' : 'target',
          syntaxValid: true,
          resolved: false,
          reason: resolved.findings.join(' '),
          remediation: `Update the reference to an existing resolvable target${context}, or provide the required task context for task-local references.`,
        });
      } else {
        findings.push({
          path: currentPath,
          value: current,
          category: 'target',
          syntaxValid: true,
          resolved: true,
          reason: 'Reference syntax and local target resolved successfully.',
          remediation: 'No remediation required.',
        });
      }
      return;
    }
    if (Array.isArray(current)) {
      for (let index = 0; index < current.length; index += 1) await visit(current[index], `${currentPath}[${index}]`);
      return;
    }
    if (current && typeof current === 'object') {
      for (const [key, child] of Object.entries(current)) await visit(child, `${currentPath}.${key}`);
    }
  };
  await visit(value, path);
  return findings;
}

/** Unresolved references that fail validation; pending targets are not failures. */
function isReferenceFailure(finding: ReferenceFinding): boolean {
  return !finding.resolved && finding.category !== 'pending';
}

function remediationForSchema(schemaPath: string, objectPath: string): string {
  return `Fix the object at ${objectPath} so it conforms to ${schemaPath}, then rerun validation.`;
}

async function trackedPath(repositoryRoot: string, repositoryPath: string): Promise<boolean> {
  try {
    await execFileAsync('git', ['-C', repositoryRoot, 'ls-files', '--error-unmatch', '--', repositoryPath], { encoding: 'utf8' });
    return true;
  } catch {
    return false;
  }
}

interface StatIdentity {
  readonly schema: 'sdlc/stat/v1';
  readonly repositoryPath: string;
  readonly fullPath: string;
  readonly tracked: boolean;
  readonly objectKind: 'file';
  readonly ref: string | null;
  readonly objectType: WorkItemObjectValidation['objectType'];
  readonly objectSchemaPath: string;
}

async function statIdentity(repositoryRoot: string, repositoryPath: string, workItemId: string, objectType: WorkItemObjectValidation['objectType'], ref: string, workItemSchemaPath = 'schemas/work-item/v2/work-item.schema.json'): Promise<StatIdentity> {
  return {
    schema: 'sdlc/stat/v1',
    repositoryPath,
    fullPath: resolve(repositoryRoot, repositoryPath),
    tracked: await trackedPath(repositoryRoot, repositoryPath),
    objectKind: 'file',
    ref,
    objectType,
    objectSchemaPath: objectType === 'work-item'
      ? workItemSchemaPath
      : 'schemas/sdlc-task-envelope/v1/sdlc-task-envelope.schema.json',
  };
}

async function validateTask(repositoryRoot: string, schemaRoot: string, temporaryDirectory: string, workItemId: string, task: TaskSummary): Promise<WorkItemObjectValidation> {
  const path = resolve(repositoryRoot, task.path);
  const relativeTaskSchema = taskSchemaPath((parseYaml(await readFile(path, 'utf8')) as Record<string, unknown>).task && typeof (parseYaml(await readFile(path, 'utf8')) as Record<string, any>).task.taskSchema === 'string'
    ? (parseYaml(await readFile(path, 'utf8')) as Record<string, any>).task.taskSchema
    : '');
  const document = parseYaml(await readFile(path, 'utf8')) as Record<string, any>;
  const envelopePath = await writeJson(temporaryDirectory, `${task.taskUid}.envelope.json`, document);
  const payloadPath = await writeJson(temporaryDirectory, `${task.taskUid}.payload.json`, { status: document.task?.status, intent: document.task?.intent, result: document.task?.result });
  const findings = [
    ...await validateDocument(join(schemaRoot, 'schemas'), 'sdlc-task-envelope/v1/sdlc-task-envelope.schema.json', envelopePath, repositoryRoot),
    ...await validateTaskPayload(schemaRoot, relativeTaskSchema, payloadPath, repositoryRoot, { status: document.task?.status, intent: document.task?.intent, result: document.task?.result }, temporaryDirectory, task.taskUid),
    ...lifecycleFindings(join(schemaRoot, 'schemas'), relativeTaskSchema, { status: document.task?.status, intent: document.task?.intent, result: document.task?.result }),
  ];
  const taskContext: TaskContext = {
    taskUid: task.taskUid,
    document: { fullPath: path, repositoryPath: task.path, format: path.endsWith('.json') ? 'json' : 'yaml', value: document },
  };
  const referenceFindings = await discoverReferenceFindings(repositoryRoot, schemaRoot, document, '$', taskContext);
  const identifierFindings = discoverIdentifierFindings(document, '$', task.taskUid).filter((finding) => !isTaskOwnedId(finding.value));
  const referenceErrors = referenceFindings.filter(isReferenceFailure);
  const schemaFindings = findings.map((finding) => `${finding}\nRemediation: ${remediationForSchema(relativeTaskSchema, task.path)}`);
  const workItemPrefix = `.docs/work-items/${workItemId}/`;
  const taskPath = task.path.startsWith(workItemPrefix) ? task.path.slice(workItemPrefix.length) : task.path;
  const identity = await statIdentity(repositoryRoot, task.path, workItemId, 'task', `${workItemId}#${taskPath}#task/${task.taskUid}`);
  return {
    path: task.path,
    ...identity,
    objectType: 'task',
    taskUid: task.taskUid,
    valid: schemaFindings.length === 0 && referenceErrors.length === 0 && identifierFindings.length === 0,
    findings: [...schemaFindings, ...identifierFindings.map((finding) => `${finding.path}: ${finding.reason}; required=${finding.requiredForm}\nRemediation: ${finding.remediation}`), ...referenceErrors.map((finding) => `${finding.path}: ${finding.reason}\nRemediation: ${finding.remediation}`)],
    schemaFindings,
    referenceFindings,
    remediation: [...schemaFindings.map((finding) => remediationForSchema(relativeTaskSchema, task.path)), ...identifierFindings.map((finding) => finding.remediation), ...referenceErrors.map((finding) => finding.remediation)],
    identifierFindings,
  };
}

/**
 * The defined one-line error for a work item without work-item.json: a missing directory, a request-only work item
 * (the directory holds only work-item-request.md), or a directory with other files. Validation never reports such a
 * work item as valid.
 */
function missingWorkItemRecordError(repositoryRoot: string, workItemId: string): DiscoveryError {
  const directory = `.docs/work-items/${workItemId}`;
  const absoluteDirectory = resolve(repositoryRoot, directory);
  if (!existsSync(absoluteDirectory) || !statSync(absoluteDirectory).isDirectory()) return new DiscoveryError(`Work item not found: ${workItemId}`);
  const entries = readdirSync(absoluteDirectory);
  if (entries.length === 1 && entries[0] === 'work-item-request.md') {
    return new DiscoveryError(`Work item ${workItemId} is request-only: ${directory}/work-item-request.md exists but work-item.json does not. Qualify the work item before running work-item validate.`);
  }
  return new DiscoveryError(`Work item record not found: ${directory}/work-item.json`);
}

/** The `Override policy:` findings of one work item and the remediation of each. */
interface OverrideValidation {
  readonly findings: readonly string[];
  readonly remediation: readonly string[];
}

/**
 * The `Override policy:` findings (WI-0174): one for every value the `workItemOverrides` of the work item's
 * work-item-request.md sets that its work-item.json does not contain. The request is read from the same tree as
 * work-item.json; a missing request, a legacy heading request, one without the member, and one that breaks the
 * request document rule add nothing.
 */
async function overrideValidation(repositoryRoot: string, workItemId: string, workItemObject: unknown): Promise<OverrideValidation> {
  const requestPath = `.docs/work-items/${workItemId}/work-item-request.md`;
  let source: string;
  try {
    source = await readFile(resolve(repositoryRoot, requestPath), 'utf8');
  } catch {
    return { findings: [], remediation: [] };
  }
  const overrides = parseRequestDocument(source)?.workItemOverrides;
  if (overrides === undefined) return { findings: [], remediation: [] };
  const missing = missingOverrides(workItemObject, overrides);
  const describe = (value: unknown): string => (isPlainObject(value) && Object.keys(value).length === 0 ? 'an object' : JSON.stringify(value));
  return {
    findings: missing.map((entry) => `Override policy: ${entry.pointer} must be ${describe(entry.expected)} as the workItemOverrides of ${requestPath} sets; work-item.json has ${entry.actual === undefined ? 'no value' : JSON.stringify(entry.actual.value)}.`),
    remediation: missing.map((entry) => `Write the value that the workItemOverrides of ${requestPath} sets at ${entry.pointer} into .docs/work-items/${workItemId}/work-item.json, then rerun validation.`),
  };
}

/** Optional inputs of {@link validateWorkItem} that callers take from their command context. */
export interface WorkItemValidationOptions {
  /**
   * The `repositories` registry of the sdlc configuration, used to read dependencies on other repositories' work
   * items. Validation never reads the configuration itself: without a registry nothing is registered, and every
   * such dependency is a `pending` reference.
   */
  readonly repositories?: RepositoryRegistry;
}

export async function validateWorkItem(
  repositoryRoot: string,
  workItemId: string,
  selectedTaskUid?: string,
  schemaRoot = packageRoot,
  options: WorkItemValidationOptions = {},
): Promise<WorkItemValidationReport> {
  if (!WORK_ITEM_ID.test(workItemId)) throw new DiscoveryError(`Invalid work-item ID: ${workItemId}`);
  const workItemPath = resolve(repositoryRoot, `.docs/work-items/${workItemId}/work-item.json`);
  if (!existsSync(workItemPath)) throw missingWorkItemRecordError(repositoryRoot, workItemId);
  const temporaryDirectory = await mkdtemp(join(tmpdir(), 'sdlc-work-item-validation-'));
  try {
    const workItemObject = JSON.parse(await readFile(workItemPath, 'utf8'));
    const workItemDocument = await writeJson(temporaryDirectory, 'work-item.json', workItemObject);
    const workItemSchemaUri = typeof workItemObject.schema === 'string' ? workItemObject.schema : '';
    const workItemSchemaMatch = /^https:\/\/schemas\.handschuh\.dev\/sdlc\/work-item\/v([1-9][0-9]*)$/u.exec(workItemSchemaUri);
    const workItemSchemaPath = workItemSchemaMatch ? `work-item/v${workItemSchemaMatch[1]}/work-item.schema.json` : 'work-item/v2/work-item.schema.json';
    const workItemFindings = await validateDocument(join(schemaRoot, 'schemas'), workItemSchemaPath, workItemDocument, repositoryRoot);
    const dependencyValidation = selectedTaskUid
      ? { references: [], findings: [], remediation: [] }
      : await validateWorkItemDependencies(repositoryRoot, schemaRoot, workItemId, workItemObject, options.repositories);
    const amendmentValidation = selectedTaskUid
      ? { findings: [], remediation: [] }
      : await validateAmendmentLinks(repositoryRoot, workItemId, workItemObject);
    const overridePolicy = selectedTaskUid
      ? { findings: [], remediation: [] }
      : await overrideValidation(repositoryRoot, workItemId, workItemObject);
    const workItemReferenceFindings = [
      ...await discoverReferenceFindings(repositoryRoot, schemaRoot, workItemObject, '$', undefined, workItemExcludedReferencePaths(workItemObject)),
      ...dependencyValidation.references,
    ];
    const workItemRepositoryPath = `.docs/work-items/${workItemId}/work-item.json`;
    const workItemIdentity = await statIdentity(repositoryRoot, workItemRepositoryPath, workItemId, 'work-item', `${workItemId}#work-item.json#work-item/${workItemId}`, `schemas/${workItemSchemaPath}`);
    const branchReport = await validateBranchContext(repositoryRoot, workItemObject as any);
    // work-item/v4 is the v3 contract without `baseline`, so v4 records get every check keyed on v3.
    const policyVersion = /\/work-item\/(v3|v4)$/u.exec(workItemSchemaUri)?.[1];
    const branchPolicyApplies = policyVersion !== undefined || workItemObject.workItemId === 'WI-0024';
    const branchFindings = branchReport.findings.map((finding) => `Branch policy: ${finding}`);
    const versionFindings = policyVersion !== undefined && !workItemObject.versionSuggestion
      ? [`Version policy: work-item/${policyVersion} requires versionSuggestion in every lifecycle state.`]
      : [];
    const deliveryFindings = branchFindings.filter((finding) => finding.includes('merge target') || finding.includes('primary') || finding.includes('remote'));
    const objects: WorkItemObjectValidation[] = [];
    if (!selectedTaskUid) objects.push({
      path: `.docs/work-items/${workItemId}/work-item.json`,
      ...workItemIdentity,
      objectType: 'work-item',
      valid: workItemFindings.length === 0 && !workItemReferenceFindings.some(isReferenceFailure) && (!branchPolicyApplies || branchFindings.length === 0) && versionFindings.length === 0 && dependencyValidation.findings.length === 0 && amendmentValidation.findings.length === 0 && overridePolicy.findings.length === 0,
      findings: [...workItemFindings.map((finding) => `${finding}\nRemediation: ${remediationForSchema(`schemas/${workItemSchemaPath}`, workItemRepositoryPath)}`), ...workItemReferenceFindings.filter(isReferenceFailure).map((finding) => `${finding.path}: ${finding.reason}\nRemediation: ${finding.remediation}`), ...(branchPolicyApplies ? branchFindings : []), ...versionFindings, ...dependencyValidation.findings, ...amendmentValidation.findings, ...overridePolicy.findings],
      schemaFindings: [...workItemFindings, ...versionFindings],
      referenceFindings: workItemReferenceFindings,
      remediation: [
        ...workItemFindings.map(() => remediationForSchema(`schemas/${workItemSchemaPath}`, workItemRepositoryPath)),
        ...workItemReferenceFindings.filter(isReferenceFailure).map((finding) => finding.remediation),
        ...(branchPolicyApplies ? branchFindings.map(() => `Switch to the declared merge target or context branch, or run sdlc work-item start --work-item ${workItemId} from the merge target.`) : []),
        ...versionFindings.map(() => `Add versionSuggestion with impact, rationale, and disclaimer to ${workItemRepositoryPath}, then rerun validation.`),
        ...dependencyValidation.remediation,
        ...amendmentValidation.remediation,
        ...overridePolicy.remediation,
      ],
    });
    const taskReport = await discoverTasks(repositoryRoot, workItemId);
    for (const finding of taskReport.findings) {
      objects.push({
        path: finding,
        schema: 'sdlc/stat/v1',
        repositoryPath: finding,
        fullPath: resolve(repositoryRoot, finding),
        tracked: false,
        objectKind: 'file',
        ref: null,
        objectType: 'task',
        objectSchemaPath: null,
        valid: false,
        findings: [finding],
      });
    }
    for (const task of taskReport.items) {
      if (!selectedTaskUid || task.taskUid === selectedTaskUid) objects.push(await validateTask(repositoryRoot, schemaRoot, temporaryDirectory, workItemId, task));
    }
    if (!selectedTaskUid) {
      const graph = await buildDependencyGraph(repositoryRoot, workItemId);
      if (!graph.valid) {
        objects.push({
          path: `.docs/work-items/${workItemId}/steps/`,
          schema: 'sdlc/stat/v1',
          repositoryPath: `.docs/work-items/${workItemId}/steps/`,
          fullPath: resolve(repositoryRoot, `.docs/work-items/${workItemId}/steps/`),
          tracked: true,
          objectKind: 'file',
          ref: null,
          objectType: 'task',
          objectSchemaPath: 'schemas/sdlc-cli-dependency-linearization/v1/sdlc-cli-dependency-linearization.schema.json',
          valid: false,
          findings: graph.findings.map((item) => `[${item.code}] ${item.message}`),
          schemaFindings: graph.findings.map((item) => `[${item.code}] ${item.message}`),
          remediation: ['Fix the dependency graph findings, then rerun work-item validation.'],
        });
      }
    }
    const validObjectCount = objects.filter((object) => object.valid).length;
    const findings = objects.flatMap((object) => object.findings);
    const references = objects.flatMap((object) => object.referenceFindings ?? []);
    const referenceErrors = references.filter(isReferenceFailure);
    return {
      schema: WORK_ITEM_VALIDATION_SCHEMA,
      workItemId,
      valid: findings.length === 0 && objects.length > 0,
      objectCount: objects.length,
      validObjectCount,
      invalidObjectCount: objects.length - validObjectCount,
      objects,
      findings,
      scope: selectedTaskUid ? 'task' : 'work-item',
      taskUid: selectedTaskUid,
      referenceCount: references.length,
      validReferenceCount: references.filter((reference) => reference.resolved).length,
      invalidReferenceCount: references.filter((reference) => !reference.syntaxValid).length,
      unresolvedReferenceCount: referenceErrors.length,
      pendingReferenceCount: references.filter((reference) => reference.category === 'pending').length,
      references,
      branch: {
        currentBranch: branchReport.currentBranch,
        detachedHead: branchReport.detachedHead,
        mergeTargetBranch: branchReport.mergeTargetBranch,
        contextBranch: branchReport.contextBranch,
        mergeTargetLocal: branchReport.mergeTargetLocal,
        mergeTargetRemote: branchReport.mergeTargetRemote,
        remotes: branchReport.remotes,
      },
      delivery: {
        primaryBranch: branchReport.mergeTargetBranch,
        tagRequired: branchReport.currentBranch === branchReport.mergeTargetBranch && workItemObject.status === 'complete',
        expectedVersion: null,
        findings: deliveryFindings,
      },
    };
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}