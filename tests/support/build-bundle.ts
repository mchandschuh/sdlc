import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, cp, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';

// Helpers of tests/build-bundle.test.ts (WI-0279). A fixture source repository is a temporary copy of an allow-list of
// this checkout's runtime files (never the whole checkout, whose .docs/work-items the live guard refuses), committed in
// its own temporary Git repository, and holds the paths a bundle must leave out. A fake `yarn` placed first on PATH
// stands in for the real one, because tests use no network: it records each invocation and plants node_modules and dist.

export const packageRoot = process.cwd();

/** The placeholder, written from parts. */
export const PLACEHOLDER = ['{{', 'SDLC_HOME', '}}'].join('');
/** The bundle's top-level entries, and the directories and files its sdlc-owned part copies from the source. */
export const TOP_LEVEL = ['.claude', 'LICENSE', 'NOTICE.md', 'SKILL.md', 'bin', 'bundle.json', 'config', 'dist', 'node_modules', 'package.json', 'schemas', 'scripts'];
export const COPIED_DIRECTORIES = ['bin', 'scripts', 'schemas', '.claude/agents', '.claude/hooks', '.claude/scripts'];
export const COPIED_FILES = ['SKILL.md', 'LICENSE', 'NOTICE.md', 'config/defaults.json'];
export const SCRIPT_WITH_PLACEHOLDER = 'scripts/planted-script.mjs';
export const HOOK_WITH_PLACEHOLDER = '.claude/hooks/planted-hook.mjs';
export const LIBRARY_WITH_PLACEHOLDER = '.claude/scripts/planted-library.mjs';
/** Paths the fixture source holds and no bundle may. */
export const EXCLUDED_PATHS = ['src/planted.ts', 'tests/planted.test.ts', '.docs/planted.md', '.claude/settings.json', '.claude/settings.local.json', '.claude/worktrees/planted/file.txt', '.claude/sdlc-orchestrator.json', '.sdlc/config.json'];
export const DEVELOPMENT_ONLY_PACKAGE = 'development-only-package';

const temporaryDirectories: string[] = [];

export async function temporaryDirectory(prefix: string): Promise<string> {
  const directory = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  temporaryDirectories.push(directory);
  return directory;
}

export async function removeTemporaryDirectories(): Promise<void> {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
}

export interface ProcessResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** The environment of a child: no inherited Git repository variables, no user configuration, then `extra`. */
export function cleanEnvironment(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) if (!key.startsWith('GIT_') && key !== 'SDLC_CONFIG') environment[key] = value;
  return { ...environment, GIT_CONFIG_NOSYSTEM: '1', ...extra };
}

export function run(command: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv = {}): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env: cleanEnvironment(env), stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

export async function git(root: string, args: readonly string[]): Promise<string> {
  const result = await run('git', ['-C', root, ...args], root);
  if (result.code !== 0) throw new Error(`git ${args.join(' ')} failed in ${root}: ${result.stderr}`);
  return result.stdout.trim();
}

export function sha256(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Every file below `root` as a path relative to it, sorted bytewise; `skip` names top-level entries left out. */
export async function listFiles(root: string, skip: readonly string[] = [], prefix = ''): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(join(root, prefix), { withFileTypes: true })) {
    const path = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    if (prefix === '' && skip.includes(entry.name)) continue;
    if (entry.isDirectory()) found.push(...await listFiles(root, skip, path));
    else found.push(path);
  }
  return found.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
}

/** The tracked and untracked files of a repository with their digests: what "unchanged" means for a source checkout. */
export async function snapshot(root: string): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  for (const path of await listFiles(root)) {
    if (path.startsWith('.git/')) continue;
    result[path] = sha256(await readFile(join(root, path)));
  }
  result['.git/status'] = await git(root, ['status', '--porcelain', '--untracked-files=all', '--ignored']);
  result['.git/head'] = await git(root, ['rev-parse', 'HEAD']);
  return result;
}

export async function hasExecuteBit(path: string): Promise<boolean> {
  return ((await stat(path)).mode & 0o111) !== 0;
}

/** The runtime files that the fixture source copies from this checkout. */
async function copyAllowList(source: string): Promise<void> {
  for (const path of [...COPIED_DIRECTORIES, 'package.json', 'yarn.lock', ...COPIED_FILES]) {
    await mkdir(dirname(join(source, path)), { recursive: true });
    await cp(join(packageRoot, path), join(source, path), { recursive: true });
  }
}

export interface FixtureSource {
  readonly parent: string;
  readonly source: string;
}

/** A committed fixture source repository: the allow-list of runtime files, and every path a bundle must leave out. */
export async function createFixtureSource(): Promise<FixtureSource> {
  const parent = await temporaryDirectory('sdlc-bb-');
  const source = join(parent, 'source');
  await mkdir(source);
  await copyAllowList(source);
  const planted: Record<string, string> = {
    'src/planted.ts': 'export const planted = true;\n',
    'tests/planted.test.ts': 'export {};\n',
    '.docs/planted.md': 'planted documentation\n',
    '.claude/settings.json': '{}\n',
    '.claude/settings.local.json': '{}\n',
    '.claude/worktrees/planted/file.txt': 'planted worktree file\n',
    '.claude/sdlc-orchestrator.json': '{ "gates": ["planted gate"], "commitTrailer": "Planted trailer" }\n',
    '.sdlc/config.json': '{ "gates": ["planted policy gate"] }\n',
    [SCRIPT_WITH_PLACEHOLDER]: `// planted script\nexport const home = '${PLACEHOLDER}';\n`,
    [HOOK_WITH_PLACEHOLDER]: `// planted hook\nexport const home = '${PLACEHOLDER}/hooks';\n`,
    [LIBRARY_WITH_PLACEHOLDER]: `// planted library\nexport const home = '${PLACEHOLDER}/.claude/scripts';\n`,
  };
  for (const [path, content] of Object.entries(planted)) {
    await mkdir(dirname(join(source, path)), { recursive: true });
    await writeFile(join(source, path), content);
  }
  await git(source, ['init', '--quiet', '--initial-branch=master']);
  await git(source, ['config', 'user.email', 'build-bundle-tests@example.invalid']);
  await git(source, ['config', 'user.name', 'build bundle tests']);
  await git(source, ['add', '--force', '--', '.']);
  await git(source, ['commit', '--quiet', '--no-verify', '-m', 'fixture source']);
  return { parent, source };
}

export type FakeYarnMode = 'minimal' | 'real';

export interface FakeYarn {
  readonly directory: string;
  readonly record: string;
}

export interface YarnInvocation {
  readonly args: string[];
  readonly cwd: string;
  readonly packageJsonSha256: string | null;
  readonly lockfileSha256: string | null;
  readonly nodeModulesBefore: boolean;
}

/**
 * A directory holding a fake `yarn`. `install` plants node_modules (in mode `real` the runtime closure of this checkout's
 * dependencies, without the type declarations, TypeScript sources, source maps and readmes that no program loads, and not
 * in the directory `staging` where build-bundle.mjs only compiles, which the fake `build` does not do; a marker package in
 * mode `minimal`) and, unless it is called with `--production`, a
 * development-only package; `build` plants dist (this checkout's built files without source maps in mode `real`, a
 * stub in mode `minimal`) and fails without the development-only package. `FAKE_YARN_FAIL=install` makes `install` exit 1.
 * Every call appends one JSON line to `record`.
 */
export async function createFakeYarn(parent: string, name = 'fake-yarn'): Promise<FakeYarn> {
  const directory = join(parent, name);
  await mkdir(directory, { recursive: true });
  const record = join(directory, 'invocations.jsonl');
  const script = [
    `#!${process.execPath}`,
    "const { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs');",
    "const { createHash } = require('node:crypto');",
    "const { basename, dirname, join } = require('node:path');",
    'const args = process.argv.slice(2);',
    'const cwd = process.cwd();',
    "const digest = (path) => (existsSync(path) ? createHash('sha256').update(readFileSync(path)).digest('hex') : null);",
    "appendFileSync(process.env.FAKE_YARN_RECORD, JSON.stringify({ args, cwd, packageJsonSha256: digest(join(cwd, 'package.json')), lockfileSha256: digest(join(cwd, 'yarn.lock')), nodeModulesBefore: existsSync(join(cwd, 'node_modules')) }) + '\\n');",
    'const checkout = process.env.FAKE_YARN_CHECKOUT;',
    "const real = process.env.FAKE_YARN_MODE === 'real';",
    "function locate(name, from) { for (let dir = from; ; dir = dirname(dir)) { const candidate = join(dir, 'node_modules', name); if (existsSync(join(candidate, 'package.json'))) return candidate; if (dir === checkout || dirname(dir) === dir) return null; } }",
    "const loaded = (path) => !/\\.(?:[cm]?ts|map|md)$/u.test(path);",
    'function closure(modules) {',
    '  const seen = new Set();',
    "  const queue = Object.keys(JSON.parse(readFileSync(join(checkout, 'package.json'), 'utf8')).dependencies).map((name) => [name, checkout]);",
    '  while (queue.length > 0) {',
    '    const [name, from] = queue.shift();',
    '    const directory = locate(name, from);',
    '    if (!directory || seen.has(directory)) continue;',
    '    seen.add(directory);',
    "    if (directory === join(checkout, 'node_modules', name)) cpSync(directory, join(modules, name), { recursive: true, verbatimSymlinks: true, filter: loaded });",
    "    const manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));",
    '    for (const dependency of Object.keys({ ...manifest.dependencies, ...manifest.optionalDependencies })) queue.push([dependency, directory]);',
    '  }',
    '}',
    "if (args[0] === 'install') {",
    "  if (process.env.FAKE_YARN_FAIL === 'install') { console.error('fake yarn: install failed'); process.exit(1); }",
    "  const modules = join(cwd, 'node_modules');",
    '  mkdirSync(modules, { recursive: true });',
    "  if (real) { if (basename(cwd) !== 'staging') closure(modules); } else { mkdirSync(join(modules, 'runtime-marker')); writeFileSync(join(modules, 'runtime-marker', 'package.json'), '{\"name\":\"runtime-marker\",\"version\":\"1.0.0\"}\\n'); }",
    `  if (!args.includes('--production')) { mkdirSync(join(modules, '${DEVELOPMENT_ONLY_PACKAGE}')); writeFileSync(join(modules, '${DEVELOPMENT_ONLY_PACKAGE}', 'package.json'), '{\"name\":\"${DEVELOPMENT_ONLY_PACKAGE}\",\"version\":\"1.0.0\"}\\n'); }`,
    '  process.exit(0);',
    '}',
    "if (args[0] === 'build') {",
    `  if (!existsSync(join(cwd, 'node_modules', '${DEVELOPMENT_ONLY_PACKAGE}'))) { console.error('fake yarn: build needs the development install'); process.exit(1); }`,
    "  if (real) cpSync(join(checkout, 'dist'), join(cwd, 'dist'), { recursive: true, filter: (path) => !path.endsWith('.map') });",
    "  else { mkdirSync(join(cwd, 'dist', 'cli'), { recursive: true }); writeFileSync(join(cwd, 'dist', 'cli', 'main.js'), 'export async function main() { return 0; }\\n'); }",
    '  process.exit(0);',
    '}',
    "console.error('fake yarn: unsupported invocation ' + args.join(' '));",
    'process.exit(1);',
    '',
  ].join('\n');
  await writeFile(join(directory, 'yarn'), script);
  await chmod(join(directory, 'yarn'), 0o755);
  return { directory, record };
}

export async function invocations(yarn: FakeYarn): Promise<YarnInvocation[]> {
  const text = await readFile(yarn.record, 'utf8').catch(() => '');
  return text.split('\n').filter(Boolean).map((line) => JSON.parse(line) as YarnInvocation);
}

export interface BuildOptions {
  readonly finalPath?: string;
  readonly yarn: FakeYarn;
  readonly mode?: FakeYarnMode;
  readonly fail?: 'install';
  readonly extraArguments?: readonly string[];
  readonly omitOut?: boolean;
}

/** Runs the source's own scripts/build-bundle.mjs with the fake yarn first on PATH. */
export function build(source: string, out: string, options: BuildOptions): Promise<ProcessResult> {
  const args = [join(source, 'scripts/build-bundle.mjs'), ...(options.omitOut ? [] : ['--out', out]), ...(options.finalPath === undefined ? [] : ['--final-path', options.finalPath]), ...(options.extraArguments ?? [])];
  return run(process.execPath, args, source, {
    PATH: `${options.yarn.directory}${delimiter}${process.env.PATH ?? ''}`,
    FAKE_YARN_RECORD: options.yarn.record,
    FAKE_YARN_CHECKOUT: packageRoot,
    FAKE_YARN_MODE: options.mode ?? 'minimal',
    ...(options.fail === undefined ? {} : { FAKE_YARN_FAIL: options.fail }),
  });
}

export interface Manifest {
  readonly schema: string;
  readonly id: string;
  readonly version: string;
  readonly hash: string;
  readonly lockfileSha256: string;
  readonly node: string;
  readonly platform: string;
  readonly sourceCommit: string;
  readonly builtAt: string;
  readonly files: { readonly path: string; readonly mode: string; readonly sha256: string; readonly installedSha256: string }[];
}

export async function readManifest(out: string): Promise<Manifest> {
  return JSON.parse(await readFile(join(out, 'bundle.json'), 'utf8')) as Manifest;
}

/** The trimmed package.json as the build writes it: the source's without devDependencies, two-space JSON and a final LF. */
export async function trimmedPackageText(source: string): Promise<string> {
  const { devDependencies: _development, ...rest } = JSON.parse(await readFile(join(source, 'package.json'), 'utf8')) as Record<string, unknown>;
  return `${JSON.stringify(rest, null, 2)}\n`;
}

/**
 * The content hash recomputed from the source repository's files and the compiled dist the bundle holds: the working
 * tree of a clean fixture source, not the build's own listing. `variant` drops the mode or uses the shipped bytes, to
 * show that the formula is what the manifest holds.
 */
export async function recomputeHash(source: string, bundle: string, variant: 'formula' | 'without-mode' | 'shipped-bytes' = 'formula'): Promise<string> {
  const entries = new Map<string, { bytes: Buffer; mode: string }>();
  const addFile = async (root: string, path: string): Promise<void> => {
    entries.set(path, { bytes: await readFile(join(root, path)), mode: (await hasExecuteBit(join(root, path))) ? '755' : '644' });
  };
  for (const directory of COPIED_DIRECTORIES) for (const path of await listFiles(join(source, directory))) await addFile(source, `${directory}/${path}`);
  for (const path of COPIED_FILES) await addFile(source, path);
  for (const path of await listFiles(join(bundle, 'dist'))) await addFile(bundle, `dist/${path}`);
  await addFile(bundle, 'package.json');
  if (variant === 'shipped-bytes') for (const path of entries.keys()) if (existsSync(join(bundle, path))) entries.set(path, { ...entries.get(path)!, bytes: await readFile(join(bundle, path)) });
  const paths = [...entries.keys()].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  const lines = paths.map((path) => [path, variant === 'without-mode' ? '' : entries.get(path)!.mode, sha256(entries.get(path)!.bytes)].join('\0') + '\n');
  lines.push(['yarn.lock', '644', sha256(await readFile(join(source, 'yarn.lock')))].join('\0') + '\n');
  return sha256(Buffer.from(lines.join('')));
}

export async function symbolicLinks(root: string, prefix = ''): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(join(root, prefix), { withFileTypes: true })) {
    const path = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isSymbolicLink()) found.push(path);
    else if (entry.isDirectory()) found.push(...await symbolicLinks(root, path));
  }
  return found;
}

export async function isSymbolicLink(path: string): Promise<boolean> {
  return (await lstat(path)).isSymbolicLink();
}

/** A minimal conforming work-item v3 record generated in code, as tests/runtime-dependencies.test.ts does. */
export function workItemRecord(root: string, workItemId: string): Record<string, unknown> {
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
    request: { source: 'conversation', text: requestText, sha256: sha256(requestText) },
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

/** A temporary repository on master with a committed work item WI-0001 and, staged only, the given records. */
export async function createWorkItemRepository(parent: string, name: string, staged: readonly { id: string; extra?: Record<string, unknown> }[]): Promise<string> {
  const root = join(parent, name);
  await mkdir(root, { recursive: true });
  await git(root, ['init', '--quiet', '--initial-branch=master']);
  await git(root, ['config', 'user.email', 'build-bundle-tests@example.invalid']);
  await git(root, ['config', 'user.name', 'build bundle tests']);
  const write = async (id: string, extra: Record<string, unknown> = {}): Promise<void> => {
    const directory = join(root, '.docs', 'work-items', id);
    await mkdir(join(directory, 'steps'), { recursive: true });
    await writeFile(join(directory, 'work-item.json'), `${JSON.stringify({ ...workItemRecord(root, id), ...extra }, null, 2)}\n`);
  };
  await write('WI-0001');
  await git(root, ['add', '--', '.']);
  await git(root, ['commit', '--quiet', '--no-verify', '-m', 'fixture']);
  for (const { id, extra } of staged) {
    await write(id, extra);
    await git(root, ['add', '--', `.docs/work-items/${id}/work-item.json`]);
  }
  return root;
}
