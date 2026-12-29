import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, type Stats } from 'node:fs';
import { createRequire } from 'node:module';
import { isAbsolute, join, parse, resolve, sep } from 'node:path';
import { FULL_OBJECT_ID, objectReadArguments, objectReadEnvironment, treeEntryNamed } from './model-repository-read.js';

/**
 * The module of a model policy's trusted function (WI-0335): `resolveModelFunctionModule` decides where the module may
 * live, reads it and returns its bytes as an immutable snapshot, or a refusal with a stable code. A repository-relative
 * path is read from the trusted primary-branch commit with read-only Git object reads, never from a planning or context
 * branch, the index or a working tree; an absolute path, which only a user policy may give, names a file of the user's
 * own below the sdlc home. The module is not loaded here and nothing it imports is resolved. It is trusted code of the
 * owner's account: these rules decide which bytes are run, and are no sandbox for what they do.
 */

export const MODEL_FUNCTION_MODULE_CODES = ['module-path-invalid', 'module-location-unapproved', 'module-missing', 'module-not-regular'] as const;
export type ModelFunctionModuleCode = (typeof MODEL_FUNCTION_MODULE_CODES)[number];

const MESSAGES: Readonly<Record<ModelFunctionModuleCode, string>> = {
  'module-path-invalid': 'the module path of the model function is not an accepted .mjs path',
  'module-location-unapproved': 'the module of the model function is not at an approved location',
  'module-missing': 'the module of the model function does not exist',
  'module-not-regular': 'the module of the model function is not a regular file reached without a symbolic link',
};

/** The `function` of a model policy, as written. */
export interface ModelFunctionDeclaration {
  readonly module: string;
  readonly export: string;
  readonly timeoutMs?: number;
}

export interface ResolveModelFunctionModuleOptions {
  /** The source of the resolved policy. `user` and `user-repository` are the user sources; every other one is committed. */
  readonly source: 'committed-explicit' | 'committed-conventional' | 'user-repository' | 'user' | 'built-in';
  readonly function: ModelFunctionDeclaration;
  /** A path inside the repository (the main checkout or a linked worktree). */
  readonly repository: string;
  /** The sdlc home: `SDLC_HOME` when set and not empty, otherwise `~/.sdlc`. */
  readonly sdlcHome: string;
  /** The trusted primary-branch commit the policy was resolved at; default: the tip of the primary branch. */
  readonly commit?: string;
}

/** The module's bytes as they were when it was resolved. */
export interface ModelFunctionModuleSnapshot {
  readonly ok: true;
  readonly kind: 'committed' | 'user-owned';
  /** The module path as the policy declares it. */
  readonly path: string;
  /** The commit a `committed` module was read at; null for a `user-owned` file. */
  readonly commit: string | null;
  readonly sha256: string;
  /** A copy of the module's bytes: changing it changes nothing of the snapshot. */
  readonly bytes: Buffer;
  readonly export: string;
  readonly timeoutMs: number | undefined;
}

export interface ModelFunctionModuleRefusal {
  readonly ok: false;
  readonly code: ModelFunctionModuleCode;
  readonly path: string;
  readonly message: string;
}

export type ModelFunctionModuleResolution = ModelFunctionModuleSnapshot | ModelFunctionModuleRefusal;

interface ConfigurationModule {
  primaryBranchOf(root: string): string | undefined;
}

let configurationModule: ConfigurationModule | undefined;
/** Loaded on first use from the sdlc root this module belongs to (src/core/ or dist/core/). */
function configuration(): ConfigurationModule {
  configurationModule ??= createRequire(import.meta.url)('../../.claude/scripts/sdlc-configuration.mjs') as ConfigurationModule;
  return configurationModule;
}

/** Thrown inside the resolver only; it is returned as the refusal. */
class Refusal extends Error {
  constructor(readonly code: ModelFunctionModuleCode) {
    super(code);
  }
}

/** Runs a read-only Git command; a failure means there is no such module at a trusted commit. */
function readObject(repository: string, args: readonly string[]): Buffer {
  try {
    return execFileSync('git', objectReadArguments(repository, args), { env: objectReadEnvironment(), stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 });
  } catch {
    throw new Refusal('module-missing');
  }
}

/** The content of the regular file tracked at `segments` in `commit`. */
function committedModule(repository: string, commit: string, segments: readonly string[]): Buffer {
  let tree = commit;
  for (const [index, segment] of segments.entries()) {
    const entry = treeEntryNamed(readObject(repository, ['ls-tree', '-z', '--full-tree', tree]), segment);
    if (entry === undefined) break;
    if (entry.mode === '120000' || entry.mode === '160000') throw new Refusal('module-not-regular');
    if (index < segments.length - 1) {
      if (entry.type !== 'tree') break;
      tree = entry.sha;
      continue;
    }
    if (entry.type !== 'blob' || (entry.mode !== '100644' && entry.mode !== '100755')) throw new Refusal('module-not-regular');
    return readObject(repository, ['cat-file', 'blob', entry.sha]);
  }
  throw new Refusal('module-missing');
}

function inspect(path: string): Stats {
  try {
    return lstatSync(path);
  } catch {
    throw new Refusal('module-missing');
  }
}

/** The content of the user-owned regular file at `path`, which lies lexically below `sdlcHome`. */
function userOwnedModule(sdlcHome: string, path: string): Buffer {
  if (!isAbsolute(sdlcHome)) throw new Refusal('module-location-unapproved');
  const home = resolve(sdlcHome);
  const prefix = home.endsWith(sep) ? home : `${home}${sep}`;
  if (!path.startsWith(prefix)) throw new Refusal('module-location-unapproved');
  const segments = path.slice(prefix.length).split(sep);
  let current = home;
  for (const [index, segment] of segments.entries()) {
    current = join(current, segment);
    const info = inspect(current);
    if (info.isSymbolicLink() || (index === segments.length - 1 && !info.isFile())) throw new Refusal('module-not-regular');
  }
  let descriptor: number;
  try {
    descriptor = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch {
    throw new Refusal('module-missing');
  }
  try {
    const info = fstatSync(descriptor);
    if (!info.isFile()) throw new Refusal('module-not-regular');
    const user = process.getuid?.();
    if (user !== undefined && info.uid !== user) throw new Refusal('module-location-unapproved');
    return readFileSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

/** The tip of the primary branch, `master` otherwise `main`. */
function primaryTip(repository: string): string {
  const primary = configuration().primaryBranchOf(repository);
  if (primary === undefined) throw new Refusal('module-missing');
  return readObject(repository, ['rev-parse', '--verify', '--quiet', `refs/heads/${primary}^{commit}`]).toString('utf8').trim();
}

interface Located {
  readonly kind: 'committed' | 'user-owned';
  readonly commit: string | null;
  readonly content: Buffer;
}

function locate(options: ResolveModelFunctionModuleOptions): Located {
  const path: unknown = options.function.module;
  if (typeof path !== 'string' || path.includes('\0')) throw new Refusal('module-path-invalid');
  const absolute = isAbsolute(path);
  const segments = absolute ? path.slice(parse(path).root.length).split(sep) : path.split('/');
  // A colon in a repository-relative path is how a revision is written (`<rev>:<path>`), so none is accepted.
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..') || !path.endsWith('.mjs') || (!absolute && path.includes(':'))) {
    throw new Refusal('module-path-invalid');
  }
  if (absolute) {
    if (options.source !== 'user' && options.source !== 'user-repository') throw new Refusal('module-location-unapproved');
    return { kind: 'user-owned', commit: null, content: userOwnedModule(options.sdlcHome, path) };
  }
  const commit = options.commit ?? primaryTip(options.repository);
  if (!FULL_OBJECT_ID.test(commit)) throw new Refusal('module-missing');
  return { kind: 'committed', commit, content: committedModule(options.repository, commit, segments) };
}

/**
 * The snapshot of the module of `options.function`, or why there is none: `module-path-invalid` (not a normalized `.mjs`
 * path, a NUL, a revision), `module-location-unapproved` (an absolute path from a committed source, or one that is not
 * a file of the user's below the sdlc home), `module-missing` and `module-not-regular` (a symbolic link or a path below
 * one, a directory, a submodule). A refusal is a value and nothing is thrown for it. Synchronous; it writes nothing.
 */
export function resolveModelFunctionModule(options: ResolveModelFunctionModuleOptions): ModelFunctionModuleResolution {
  const declaration = options.function;
  let located: Located;
  try {
    located = locate(options);
  } catch (error) {
    const code = error instanceof Refusal ? error.code : 'module-missing';
    return Object.freeze({ ok: false as const, code, path: declaration.module, message: `${MESSAGES[code]}: ${declaration.module}` });
  }
  const content = Buffer.from(located.content);
  return Object.freeze({
    ok: true as const,
    kind: located.kind,
    path: declaration.module,
    commit: located.commit,
    sha256: createHash('sha256').update(content).digest('hex'),
    // A Buffer cannot be frozen, so the snapshot keeps its own and hands out copies.
    get bytes(): Buffer {
      return Buffer.from(content);
    },
    export: declaration.export,
    timeoutMs: declaration.timeoutMs,
  });
}
