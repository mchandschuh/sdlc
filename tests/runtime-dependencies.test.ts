import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { builtinModules } from 'node:module';
import { existsSync } from 'node:fs';
import { chmod, cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join, relative, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveSdlcConfig, SDLC_CONFIG_SCHEMA, SDLC_CONFIG_SCHEMA_V2 } from '../src/core/configuration.js';
import { validateWorkItem } from '../src/core/work-item-validation.js';

const execFileAsync = promisify(execFile);
const packageRoot = resolve(import.meta.dirname, '..');
/** The name of the sibling package this work item removes, built from parts: tests/cli-help.test.ts forbids the literal. */
const SIBLING_PACKAGE = ['nodejs', 'common'].join('-');
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function temporaryDirectory(prefix: string): Promise<string> {
  const directory = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  temporaryDirectories.push(directory);
  return directory;
}

async function writeConfig(directory: string, content: unknown, name = 'config.json'): Promise<void> {
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, name), typeof content === 'string' ? content : JSON.stringify(content));
}

/** The shipped config/defaults.json of this checkout: a defaults layer must be complete (WI-0283). */
async function shippedDefaults(): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(join(packageRoot, 'config', 'defaults.json'), 'utf8')) as Record<string, unknown>;
}

/** The application layer since WI-0283: config/defaults.json of the application source directory, a complete defaults file plus `extra`. */
async function writeDefaults(directory: string, extra: Record<string, unknown> = {}): Promise<void> {
  await writeConfig(directory, { ...await shippedDefaults(), ...extra }, 'defaults.json');
}

interface ConfigRoots {
  readonly application: string;
  readonly home: string;
  readonly environment: string;
  readonly options: { applicationSourceDirectory: string; homeDirectory: string; environment: Record<string, string> };
}

/** Explicit application, home and environment roots under one temporary directory, none of them written yet. */
async function configRoots(): Promise<ConfigRoots> {
  const root = await temporaryDirectory('sdlc-config-roots-');
  const application = join(root, 'application', 'config');
  const home = join(root, 'home', '.sdlc');
  const environment = join(root, 'environment');
  await mkdir(environment, { recursive: true });
  return {
    application,
    home,
    environment,
    options: { applicationSourceDirectory: join(root, 'application'), homeDirectory: join(root, 'home'), environment: { SDLC_CONFIG: environment } },
  };
}


async function git(root: string, args: readonly string[]): Promise<void> {
  await execFileAsync('git', ['-C', root, ...args], { encoding: 'utf8' });
}

/** A minimal conforming work-item v3 record generated in code. */
function workItemRecord(root: string, workItemId: string): Record<string, unknown> {
  const requestText = `Request of ${workItemId}.`;
  return {
    schema: 'https://schemas.handschuh.dev/sdlc/work-item/v3',
    workItemId,
    status: 'planned',
    title: `Fixture ${workItemId}`,
    objective: `Fixture objective of ${workItemId}.`,
    repository: { root, authority: 'local' },
    context: {
      mergeTarget: { branch: 'master' },
      branch: { name: `${workItemId}-fixture`, created: false, rationale: 'Fixture context branch.' },
    },
    request: { source: 'conversation', text: requestText, sha256: createHash('sha256').update(requestText).digest('hex') },
    scope: [{ name: 'fixture-scope', description: `Fixture scope of ${workItemId}.`, reason: 'Fixture scope reason.' }],
    nonGoals: [{ name: 'fixture-non-goal', description: 'Fixture non-goal.', reason: 'Fixture non-goal reason.', forbiddenFileWrites: [], forbiddenFileReads: [] }],
    requirements: {
      items: [{
        id: `${workItemId}_REQ_001`,
        name: 'fixture-requirement',
        description: `Fixture requirement of ${workItemId}.`,
        reason: 'Fixture requirement reason.',
        acceptanceCriteria: [{ id: `${workItemId}_REQ_001_AC_001`, description: `Fixture acceptance criterion of ${workItemId}.` }],
      }],
    },
    stepsPath: `.docs/work-items/${workItemId}/steps/`,
    versionSuggestion: { impact: 'revision', rationale: 'Fixture rationale.', disclaimer: 'Fixture disclaimer.' },
  };
}

const CONFORMING_ID = 'WI-0001';
const VIOLATING_ID = 'WI-0002';
const VIOLATED_KEYWORD = '[additionalProperties]';

/** A temporary Git repository on master with a conforming work item and one that violates its schema. */
async function validatorFixtureRepository(): Promise<string> {
  const root = await temporaryDirectory('sdlc-runtime-dependencies-repository-');
  await git(root, ['init', '--quiet', '--initial-branch=master']);
  await git(root, ['config', 'user.email', 'runtime-dependencies-tests@example.invalid']);
  await git(root, ['config', 'user.name', 'runtime dependencies tests']);
  for (const [workItemId, extra] of [[CONFORMING_ID, {}], [VIOLATING_ID, { bogusRecordProperty: true }]] as const) {
    const directory = join(root, '.docs', 'work-items', workItemId);
    await mkdir(join(directory, 'steps'), { recursive: true });
    await writeFile(join(directory, 'work-item.json'), `${JSON.stringify({ ...workItemRecord(root, workItemId), ...extra }, null, 2)}\n`);
  }
  await git(root, ['add', '--', '.']);
  await git(root, ['commit', '--quiet', '-m', 'fixture']);
  return root;
}

/** A directory holding a `schema-validate` executable that records every call in `log` and succeeds without output. */
async function decoyValidator(): Promise<{ readonly directory: string; readonly log: string }> {
  const directory = await temporaryDirectory('sdlc-runtime-dependencies-decoy-');
  const log = join(directory, 'calls.log');
  const executable = join(directory, 'schema-validate');
  await writeFile(executable, `#!/bin/sh\necho "$0 $*" >> "${log}"\nexit 0\n`);
  await chmod(executable, 0o755);
  return { directory, log };
}

async function decoyCalls(log: string): Promise<string> {
  return readFile(log, 'utf8').catch(() => '');
}

/** The first directory of the caller's PATH that holds an executable `name`. */
function executableDirectory(name: string): string {
  for (const directory of (process.env.PATH ?? '').split(delimiter)) {
    if (directory && existsSync(join(directory, name))) return directory;
  }
  throw new Error(`${name} is not on PATH`);
}

/** A PATH of the decoy, the node directory and the git directory: no other `schema-validate` can be found. */
function decoyPath(decoyDirectory: string): string {
  return [...new Set([decoyDirectory, dirname(process.execPath), executableDirectory('git')])].join(delimiter);
}

/** Run `action` with the given variables set (undefined unsets), restoring the previous values afterwards. */
async function withEnvironment<T>(variables: Readonly<Record<string, string | undefined>>, action: () => Promise<T>): Promise<T> {
  const previous = Object.fromEntries(Object.keys(variables).map((name) => [name, process.env[name]]));
  const apply = (values: Readonly<Record<string, string | undefined>>): void => {
    for (const [name, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
  apply(variables);
  try {
    return await action();
  } finally {
    apply(previous);
  }
}

interface SourceFile {
  readonly path: string;
  readonly content: string;
}

/** Every file below `directory` (relative to the package root) whose name matches `include`, read from disk. */
async function collectFiles(directory: string, include: RegExp, recursive = true): Promise<SourceFile[]> {
  const files: SourceFile[] = [];
  for (const entry of await readdir(join(packageRoot, directory), { withFileTypes: true })) {
    const path = `${directory}/${entry.name}`;
    if (entry.isDirectory()) {
      if (recursive) files.push(...await collectFiles(path, include, recursive));
    } else if (entry.isFile() && include.test(entry.name)) {
      files.push({ path, content: await readFile(join(packageRoot, path), 'utf8') });
    }
  }
  return files;
}

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//gu, '').replace(/^\s*\/\/.*$/gmu, '');
}

/** How often `code` has the exact literal 'schema-validate' other than as a property lookup (`['schema-validate']`) or in a comparison (`=== 'schema-validate'`). */
function bareExecutableNames(code: string): number {
  return [...code.matchAll(/(['"`])schema-validate\1/gu)].filter((match) => !/(?:\[|[=!]==?\s*)$/u.test(code.slice(0, match.index))).length;
}

/**
 * The files under src/ that name a path inside a home directory or a `.cline` skills directory, and the files outside
 * src/vendor/ that use the bare name `schema-validate` as an executable name (a fallback, default or argument, not a
 * property lookup or a comparison) in code.
 */
function validatorPathFindings(files: readonly SourceFile[]): Array<{ path: string; rule: string }> {
  const findings: Array<{ path: string; rule: string }> = [];
  for (const file of files) {
    if (/\/(?:home|Users)\/[^/\s'"`]+/u.test(file.content)) findings.push({ path: file.path, rule: 'home-directory-path' });
    if (/\.cline\b/u.test(file.content)) findings.push({ path: file.path, rule: 'cline-skills-path' });
    if (!file.path.startsWith('src/vendor/') && bareExecutableNames(stripComments(file.content)) > 0) findings.push({ path: file.path, rule: 'bare-executable-name' });
  }
  return findings;
}

/** The bare module specifiers a source file imports, exports from, dynamically imports or requires, outside comments. */
function moduleSpecifiers(source: string): string[] {
  const code = stripComments(source);
  const patterns = [
    /\b(?:import|export)\s+(?:[^'"();]*?\sfrom\s+)?['"]([^'"]+)['"]/gu,
    /\bimport\(\s*['"]([^'"]+)['"]\s*\)/gu,
    /\brequire\(\s*['"]([^'"]+)['"]\s*\)/gu,
    /\bcreateRequire\((?:[^()]|\([^()]*\))*\)(?:\.resolve)?\(\s*['"]([^'"]+)['"]\s*\)/gu,
  ];
  return patterns.flatMap((pattern) => [...code.matchAll(pattern)].map((match) => match[1]!));
}

function packageName(specifier: string): string {
  const parts = specifier.split('/');
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]!;
}

interface Manifest {
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly devDependencies?: Readonly<Record<string, string>>;
  readonly peerDependencies?: Readonly<Record<string, string>>;
  readonly optionalDependencies?: Readonly<Record<string, string>>;
}

const DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'] as const;
const REQUIRED_RUNTIME_DEPENDENCIES = ['yaml', 'yargs', 'simple-git', 'ajv'] as const;

/** The findings for a package.json, a yarn.lock and the files under src/ that tie the build to a sibling directory. */
function pathDependencyFindings(manifest: Manifest, lock: string, sources: readonly SourceFile[], declarationExists: boolean): string[] {
  const findings: string[] = [];
  for (const field of DEPENDENCY_FIELDS) {
    for (const [name, specifier] of Object.entries(manifest[field] ?? {})) {
      if (name === SIBLING_PACKAGE) findings.push(`package.json ${field}: ${name}`);
      if (/^(?:file|link|portal):|^(?:\.{1,2}\/|\/|~)/u.test(specifier)) findings.push(`package.json ${field}: ${name} ${specifier}`);
    }
  }
  for (const line of lock.split('\n')) {
    if (/@(?:file|link|portal):|^\s+resolved "(?:file|link):/u.test(line) || line.startsWith(`"${SIBLING_PACKAGE}@`) || line.startsWith(`${SIBLING_PACKAGE}@`)) findings.push(`yarn.lock: ${line.trim()}`);
  }
  for (const file of sources) {
    if (moduleSpecifiers(file.content).some((specifier) => packageName(specifier) === SIBLING_PACKAGE)) findings.push(`${file.path}: imports ${SIBLING_PACKAGE}`);
  }
  if (declarationExists) findings.push(`src/types/${SIBLING_PACKAGE}.d.ts exists`);
  return findings;
}

/** The findings for runtime files that import a package that is neither built in nor in `dependencies`. */
function runtimeClosureFindings(manifest: Manifest, files: readonly SourceFile[]): string[] {
  const declared = new Set(Object.keys(manifest.dependencies ?? {}));
  const builtIns = new Set(builtinModules.flatMap((name) => [name, `node:${name}`]));
  const findings: string[] = [];
  for (const name of REQUIRED_RUNTIME_DEPENDENCIES) if (!declared.has(name)) findings.push(`dependencies lacks ${name}`);
  for (const file of files) {
    for (const specifier of moduleSpecifiers(file.content)) {
      if (specifier.startsWith('.') || specifier.startsWith('/') || specifier.startsWith('node:') || builtIns.has(specifier)) continue;
      if (!declared.has(packageName(specifier))) findings.push(`${file.path}: ${specifier}`);
    }
  }
  return findings;
}

async function runtimeFiles(): Promise<SourceFile[]> {
  return [
    ...await collectFiles('src', /\.ts$/u),
    ...await collectFiles('bin', /\.js$/u),
    ...await collectFiles('scripts', /\.(?:mjs|js)$/u),
    ...await collectFiles('.claude/scripts', /\.(?:mjs|js)$/u),
    ...await collectFiles('.claude/hooks', /\.(?:mjs|js)$/u),
  ];
}

async function readManifest(): Promise<Manifest> {
  return JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8')) as Manifest;
}

/** The installed directory of `name` as Node.js resolves it from `fromDirectory`, relative to the package root. */
function installedDirectory(name: string, fromDirectory: string): string | undefined {
  for (let directory = fromDirectory; ; directory = dirname(directory)) {
    const candidate = join(directory, 'node_modules', name);
    if (existsSync(join(candidate, 'package.json'))) return relative(packageRoot, candidate);
    if (directory === packageRoot || dirname(directory) === directory) return undefined;
  }
}

/** The installed directories of the declared `dependencies` and everything they need at runtime, outermost only. */
async function runtimeClosureDirectories(manifest: Manifest): Promise<string[]> {
  const found = new Set<string>();
  const queue: Array<{ name: string; from: string; optional: boolean }> = Object.keys(manifest.dependencies ?? {}).map((name) => ({ name, from: packageRoot, optional: false }));
  while (queue.length > 0) {
    const { name, from, optional } = queue.pop()!;
    const directory = installedDirectory(name, from);
    if (!directory) {
      if (optional) continue;
      throw new Error(`${name} is not installed for ${from}`);
    }
    if (found.has(directory)) continue;
    found.add(directory);
    const dependencyManifest = JSON.parse(await readFile(join(packageRoot, directory, 'package.json'), 'utf8')) as Manifest;
    for (const dependency of Object.keys(dependencyManifest.dependencies ?? {})) queue.push({ name: dependency, from: join(packageRoot, directory), optional: false });
    for (const dependency of Object.keys(dependencyManifest.optionalDependencies ?? {})) queue.push({ name: dependency, from: join(packageRoot, directory), optional: true });
  }
  return [...found].filter((directory) => ![...found].some((other) => other !== directory && directory.startsWith(`${other}/`))).sort();
}

/** A copy of the built package in `destination`, with a node_modules that holds only its runtime closure. */
async function copyBuiltPackage(destination: string): Promise<void> {
  for (const entry of ['bin', 'dist', 'schemas', 'scripts', '.claude/scripts', 'config', 'package.json']) {
    await cp(join(packageRoot, entry), join(destination, entry), { recursive: true });
  }
  for (const directory of await runtimeClosureDirectories(await readManifest())) {
    await cp(join(packageRoot, directory), join(destination, directory), { recursive: true });
  }
}

interface ProcessResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

async function runNode(args: readonly string[], cwd: string, env: NodeJS.ProcessEnv): Promise<ProcessResult> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, args, { cwd, env, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    return { exitCode: 0, stdout, stderr };
  } catch (error) {
    const failure = error as { code?: number; stdout?: string; stderr?: string };
    return { exitCode: typeof failure.code === 'number' ? failure.code : -1, stdout: failure.stdout ?? '', stderr: failure.stderr ?? '' };
  }
}


describe('WI-0278 runtime dependencies from the package', () => {
  // SDLC-TEST-CASE: WI-0278-10000000_TC-CONFIG-UNCHANGED
  it('WI-0278-10000000_TC-CONFIG-UNCHANGED resolveSdlcConfig reads, layers, accepts and refuses configuration as before', async () => {
    const schema = SDLC_CONFIG_SCHEMA;
    // Each layer alone, with the source reported for it (the shipped defaults of the application are no source).
    for (const layer of ['application', 'home', 'environment'] as const) {
      const roots = await configRoots();
      const registry = join(roots.environment, `${layer}-registry`);
      if (layer === 'application') await writeDefaults(roots.application, { schemaRegistryRoot: registry });
      else {
        await writeDefaults(roots.application);
        await writeConfig(roots[layer], { schema, schemaRegistryRoot: registry });
      }
      const resolved = await resolveSdlcConfig(roots.options);
      expect(resolved, layer).toEqual(layer === 'application'
        ? { config: { schemaRegistryRoot: registry } }
        : { config: { schemaRegistryRoot: registry }, source: layer === 'home' ? 'user' : layer, sourcePath: join(roots[layer], 'config.json') });
    }

    // All three layers: objects merge, scalars of the later layer win, the last layer is the source.
    const roots = await configRoots();
    await writeDefaults(roots.application, { repositoryRoot: '/application/repository', repositories: { alpha: '/application/alpha', beta: '/application/beta' } });
    await writeConfig(roots.home, { schema, schemaRegistryRoot: '/home/registry', repositories: { beta: '/home/beta', gamma: '/home/gamma' } });
    await writeConfig(roots.environment, { repositories: { gamma: '/environment/gamma' } });
    const layered = await resolveSdlcConfig(roots.options);
    expect(layered).toEqual({
      config: {
        repositoryRoot: '/application/repository',
        schemaRegistryRoot: '/home/registry',
        repositories: { alpha: '/application/alpha', beta: '/home/beta', gamma: '/environment/gamma' },
      },
      source: 'environment',
      sourcePath: join(roots.environment, 'config.json'),
    });
    // Without the environment variable the user layer (<sdlc home>/config.json, once the home layer) is the last one.
    const withoutEnvironment = await resolveSdlcConfig({ ...roots.options, environment: {} });
    expect(withoutEnvironment.source).toBe('user');
    expect(withoutEnvironment.config?.repositories).toEqual({ alpha: '/application/alpha', beta: '/home/beta', gamma: '/home/gamma' });

    // No configuration file but the shipped defaults: no source and none of the keys the CLI reads.
    const empty = await configRoots();
    await writeDefaults(empty.application);
    await expect(resolveSdlcConfig(empty.options)).resolves.toEqual({ config: {} });
    // Without the shipped defaults nothing resolves.
    const missing = await configRoots();
    await expect(resolveSdlcConfig(missing.options)).rejects.toThrow(`${join(missing.application, 'defaults.json')}: is missing`);

    // Refused inputs, with their messages (each names the file that introduced the problem since WI-0283).
    const refused = async (content: unknown, options?: (roots: ConfigRoots) => Partial<ConfigRoots['options']>): Promise<string> => {
      const target = await configRoots();
      await writeDefaults(target.application);
      await writeConfig(target.home, content);
      const file = join(target.home, 'config.json');
      return resolveSdlcConfig({ ...target.options, ...options?.(target) }).then(() => 'resolved', (error: Error) => `${error.name}: ${error.message.replaceAll(file, '<home file>').replaceAll(target.environment, '<environment>')}`);
    };
    expect(await refused('{ not json')).toBe('DiscoveryError: <home file>: is not valid JSON');
    expect(await refused('[1]')).toBe('DiscoveryError: <home file>: does not hold a JSON object');
    expect(await refused({ schema, extra: true })).toBe('DiscoveryError: <home file>: unknown key "extra"');
    expect(await refused({ schema: 'https://example.com/other' })).toBe(`DiscoveryError: <home file>: schema must be ${SDLC_CONFIG_SCHEMA_V2} or ${SDLC_CONFIG_SCHEMA}`);
    expect(await refused({ schema, schemaRegistryRoot: 'relative/registry' })).toBe('DiscoveryError: <home file>: schemaRegistryRoot must be an absolute path without parent traversal.');
    expect(await refused({ schema, repositories: ['x'] })).toBe('DiscoveryError: <home file>: repositories must be an object mapping names to absolute paths.');
    expect(await refused({ schema, repositories: { '': '/x' } })).toBe('DiscoveryError: <home file>: repositories must not contain an empty name.');
    expect(await refused({ schema }, () => ({ homeDirectory: 'relative-home' }))).toBe('DiscoveryError: homeDirectory must be an absolute path.');
    expect(await refused({ schema }, (target) => ({ environment: { SDLC_CONFIG: join(target.environment, 'missing') } }))).toBe('DiscoveryError: <environment>/missing: Configuration environment root could not be inspected.');
    expect(await refused({ schema }, () => ({ environment: { SDLC_CONFIG: 'relative-root' } }))).toBe('DiscoveryError: relative-root: SDLC_CONFIG root must be an absolute path.');
  });

  // SDLC-TEST-CASE: WI-0278-10000000_TC-NO-PATH-VALIDATOR
  it('WI-0278-10000000_TC-NO-PATH-VALIDATOR validates work items with the package validator and never calls a schema-validate on PATH', async () => {
    const root = await validatorFixtureRepository();
    const home = await temporaryDirectory('sdlc-runtime-dependencies-home-');
    const decoy = await decoyValidator();
    const { conforming, violating } = await withEnvironment({ PATH: decoyPath(decoy.directory), SDLC_SCHEMA_VALIDATE: undefined, SDLC_CONFIG: undefined, HOME: home }, async () => ({
      conforming: await validateWorkItem(root, CONFORMING_ID, undefined, packageRoot),
      violating: await validateWorkItem(root, VIOLATING_ID, undefined, packageRoot),
    }));
    expect(conforming.findings).toEqual([]);
    expect(conforming.valid).toBe(true);
    expect(violating.valid).toBe(false);
    expect(violating.findings.filter((finding) => finding.startsWith('FAIL ') && finding.includes(VIOLATED_KEYWORD))).toHaveLength(1);
    expect(await decoyCalls(decoy.log)).toBe('');
  }, 60_000);

  // SDLC-TEST-CASE: WI-0278-10000000_TC-NO-EXTERNAL-VALIDATOR-PATH
  it('WI-0278-10000000_TC-NO-EXTERNAL-VALIDATOR-PATH names no home or .cline validator path and no bare schema-validate default under src/', async () => {
    const files = await collectFiles('src', /./u);
    expect(validatorPathFindings(files)).toEqual([]);
    expect(files.some((file) => file.path === 'src/vendor/schema-validate/VENDORED.md')).toBe(true);
    // Each kind planted in a copy of one scanned file is reported, and only for that file.
    const target = 'src/core/work-item-validation.ts';
    const plant = (line: string): SourceFile[] => files.map((file) => file.path === target ? { ...file, content: `${file.content}\n${line}\n` } : file);
    const cases: Array<[string, string]> = [
      ["const local = '/home/someone/tools/schema-validate';", 'home-directory-path'],
      ["const local = '/Users/someone/tools/schema-validate';", 'home-directory-path'],
      ["const local = join(base, '.cline', 'skills', 'sdlc');\nconst skills = '.cline/skills/sdlc';", 'cline-skills-path'],
      ["const fallback = exists ? local : 'schema-validate';", 'bare-executable-name'],
      ['const executable = process.env.OTHER ?? "schema-validate";', 'bare-executable-name'],
      ["return `schema-validate`;", 'bare-executable-name'],
      ["const candidates = [bundled, 'schema-validate'];", 'bare-executable-name'],
    ];
    for (const [line, rule] of cases) expect(validatorPathFindings(plant(line)), line).toEqual([{ path: target, rule }]);
    // The same use in a comment, in a property lookup, in a comparison, or in the vendored copy is not a default executable.
    for (const line of ["// const fallback = exists ? local : 'schema-validate';", "const bin = bins?.['schema-validate'];", "const same = manifest.name !== 'schema-validate';"]) {
      expect(validatorPathFindings(plant(line)), line).toEqual([]);
    }
    const vendoredTarget = files.find((file) => file.path.startsWith('src/vendor/schema-validate/') && file.path.endsWith('.ts'))!;
    const vendored = files.map((file) => file === vendoredTarget ? { ...file, content: `${file.content}\nconst name = x ? y : 'schema-validate';\n` } : file);
    expect(validatorPathFindings(vendored)).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0278-10000000_TC-NO-PATH-DEPENDENCY
  it('WI-0278-10000000_TC-NO-PATH-DEPENDENCY declares no path-relative dependency and imports no sibling package under src/', async () => {
    const manifest = await readManifest();
    const lock = await readFile(join(packageRoot, 'yarn.lock'), 'utf8');
    const sources = await collectFiles('src', /\.ts$/u);
    const declarationExists = existsSync(join(packageRoot, 'src', 'types', `${SIBLING_PACKAGE}.d.ts`));
    expect(pathDependencyFindings(manifest, lock, sources, declarationExists)).toEqual([]);
    // The configuration code that src/core/configuration.ts calls is the one resolution module of .claude/scripts, which
    // ships with the package; no configuration code of src/ merges layers of its own any more (WI-0283).
    const configuration = sources.find((file) => file.path === 'src/core/configuration.ts')!;
    expect(configuration.content).toContain('.claude/scripts/sdlc-configuration.mjs');
    expect(sources.find((file) => file.path === 'src/core/configuration-files.ts')).toBeUndefined();
    expect(existsSync(join(packageRoot, '.claude', 'scripts', 'sdlc-configuration.mjs'))).toBe(true);
    // Planted path dependencies, lock entries, imports and the declaration file are reported.
    const planted = (field: (typeof DEPENDENCY_FIELDS)[number], name: string, specifier: string): Manifest => ({ ...manifest, [field]: { ...manifest[field], [name]: specifier } });
    expect(pathDependencyFindings(planted('dependencies', SIBLING_PACKAGE, '1.0.0'), lock, sources, false)).toEqual([`package.json dependencies: ${SIBLING_PACKAGE}`]);
    expect(pathDependencyFindings(planted('devDependencies', 'sibling', 'file:../sibling'), lock, sources, false)).toEqual(['package.json devDependencies: sibling file:../sibling']);
    expect(pathDependencyFindings(planted('optionalDependencies', 'sibling', 'link:../sibling'), lock, sources, false)).toEqual(['package.json optionalDependencies: sibling link:../sibling']);
    expect(pathDependencyFindings(planted('peerDependencies', 'sibling', '../sibling'), lock, sources, false)).toEqual(['package.json peerDependencies: sibling ../sibling']);
    expect(pathDependencyFindings(manifest, `${lock}\n${SIBLING_PACKAGE}@file:../${SIBLING_PACKAGE}:\n  version "1.0.0"\n`, sources, false)).toEqual([`yarn.lock: ${SIBLING_PACKAGE}@file:../${SIBLING_PACKAGE}:`]);
    expect(pathDependencyFindings(manifest, `${lock}\nother@^1.0.0:\n  resolved "file:../other"\n`, sources, false)).toEqual(['yarn.lock: resolved "file:../other"']);
    const importing = sources.map((file) => file.path === 'src/cli/main.ts' ? { ...file, content: `${file.content}\nimport '${SIBLING_PACKAGE}/dist/src/config/index.js';\n` } : file);
    expect(pathDependencyFindings(manifest, lock, importing, false)).toEqual([`src/cli/main.ts: imports ${SIBLING_PACKAGE}`]);
    expect(pathDependencyFindings(manifest, lock, sources, true)).toEqual([`src/types/${SIBLING_PACKAGE}.d.ts exists`]);
  });

  // SDLC-TEST-CASE: WI-0278-10000000_TC-RUNTIME-CLOSURE
  it('WI-0278-10000000_TC-RUNTIME-CLOSURE imports only built-ins and declared dependencies in every runtime file', async () => {
    const manifest = await readManifest();
    const files = await runtimeFiles();
    expect(runtimeClosureFindings(manifest, files)).toEqual([]);
    for (const required of ['src/core/work-item-validation.ts', 'bin/cli.js', 'bin/schema-validate.js', 'scripts/launch.mjs', '.claude/scripts/sdlc-dispatch-preview.mjs', '.claude/hooks/sdlc-agent-guard.mjs']) {
      expect(files.map((file) => file.path), required).toContain(required);
    }
    // The specifiers found cover the packages the runtime needs, so an empty extraction cannot pass.
    const imported = new Set(files.flatMap((file) => moduleSpecifiers(file.content)).map(packageName));
    for (const name of REQUIRED_RUNTIME_DEPENDENCIES) expect(imported.has(name), name).toBe(true);
    // A planted import of an undeclared package, in each import form, is reported; so is ajv in devDependencies only.
    const target = '.claude/scripts/sdlc-dispatch-preview.mjs';
    for (const line of ["import 'left-pad';", "import leftPad from 'left-pad/index.js';", "const leftPad = await import('left-pad');", "const leftPad = require('left-pad');", "const leftPad = createRequire(import.meta.url)('left-pad');", "const leftPad = createRequire(join(root, 'x.mjs')).resolve('left-pad');"]) {
      const planted = files.map((file) => file.path === target ? { ...file, content: `${file.content}\n${line}\n` } : file);
      expect(runtimeClosureFindings(manifest, planted), line).toEqual([`${target}: ${line.match(/'(left-pad[^']*)'/u)![1]}`]);
    }
    const { ajv, ...others } = manifest.dependencies!;
    expect(runtimeClosureFindings({ ...manifest, dependencies: others, devDependencies: { ...manifest.devDependencies, ajv } }, files).sort()).toEqual([
      'dependencies lacks ajv',
      ...files.filter((file) => moduleSpecifiers(file.content).some((specifier) => packageName(specifier) === 'ajv')).map((file) => `${file.path}: ajv/dist/2020.js`),
    ].sort());
  });

  // SDLC-TEST-CASE: WI-0278-10000000_TC-COPIED-PACKAGE
  it('WI-0278-10000000_TC-COPIED-PACKAGE validates work items and loads the dispatch preview from a copy of the built package without schema-validate on PATH', async () => {
    expect(existsSync(join(packageRoot, 'dist', 'cli', 'main.js')), 'run yarn build before the tests').toBe(true);
    const copy = await temporaryDirectory('sdlc-runtime-dependencies-copy-');
    await copyBuiltPackage(copy);
    const root = await validatorFixtureRepository();
    const home = await temporaryDirectory('sdlc-runtime-dependencies-home-');
    const decoy = await decoyValidator();
    const environment: NodeJS.ProcessEnv = { PATH: decoyPath(decoy.directory), HOME: home };
    const cli = join(copy, 'bin', 'cli.js');

    const conforming = await runNode([cli, 'work-item', 'validate', '--work-item', CONFORMING_ID, '--repository-root', root, '--json'], root, environment);
    expect(conforming.stderr).toBe('');
    expect(conforming.exitCode).toBe(0);
    expect(JSON.parse(conforming.stdout)).toMatchObject({ valid: true, findings: [] });

    const violating = await runNode([cli, 'work-item', 'validate', '--work-item', VIOLATING_ID, '--repository-root', root, '--json'], root, environment);
    expect(violating.exitCode).toBe(1);
    const report = JSON.parse(violating.stdout) as { valid: boolean; findings: string[] };
    expect(report.valid).toBe(false);
    expect(report.findings.filter((finding) => finding.startsWith('FAIL ') && finding.includes(VIOLATED_KEYWORD))).toHaveLength(1);

    // The launcher also runs as a process from the copy, on a conforming and on a violating document.
    const launcher = join(copy, 'bin', 'schema-validate.js');
    const schemas = join(copy, 'schemas');
    const documents = await temporaryDirectory('sdlc-runtime-dependencies-documents-');
    const launched: ProcessResult[] = [];
    for (const [name, record] of [['conforming.json', workItemRecord(root, CONFORMING_ID)], ['violating.json', { ...workItemRecord(root, VIOLATING_ID), bogusRecordProperty: true }]] as const) {
      await writeFile(join(documents, name), JSON.stringify(record));
      launched.push(await runNode([launcher, '--root', schemas, '--schema', join(schemas, 'work-item', 'v3', 'work-item.schema.json'), '--document', join(documents, name)], documents, environment));
    }
    expect(launched.map((run) => run.exitCode)).toEqual([0, 1]);
    expect(launched[1]!.stderr).toContain(VIOLATED_KEYWORD);

    // The dispatch preview loads from the copy, and its `yaml` import resolves inside the copy.
    const script = join(copy, '.claude', 'scripts', 'sdlc-dispatch-preview.mjs');
    const preview = await runNode(['--input-type=module', '-e', [
      "import { createRequire } from 'node:module';",
      "import { pathToFileURL } from 'node:url';",
      "const script = process.env.PREVIEW_SCRIPT;",
      "await import(pathToFileURL(script).href);",
      "console.log(JSON.stringify({ yaml: createRequire(script).resolve('yaml') }));",
    ].join('\n')], documents, { ...environment, PREVIEW_SCRIPT: script });
    expect(preview.stderr).toBe('');
    expect(preview.exitCode).toBe(0);
    expect((JSON.parse(preview.stdout) as { yaml: string }).yaml.startsWith(`${join(copy, 'node_modules')}/`)).toBe(true);

    expect(await decoyCalls(decoy.log)).toBe('');
  }, 120_000);
});
