/**
 * Vitest setup file: fail any test that accesses the repository's own `.docs/work-items`.
 *
 * That data is mutable (work items are qualified, completed, and edited), so a test that
 * reads it is not deterministic. Tests must build temporary repositories or use test-owned
 * fixtures instead. The guard wraps node:fs, node:fs/promises, and node:child_process, refuses
 * every access aimed at `<repository root>/.docs/work-items`, and records it so the current
 * test fails even when the test swallows the refusal. There is no opt-out.
 */
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeEach, expect } from 'vitest';

export interface LiveWorkItemAccess {
  readonly operation: string;
  readonly path: string;
}

interface GuardState {
  readonly records: LiveWorkItemAccess[];
  installed: boolean;
  currentTest: string | null;
}

const STATE_KEY = Symbol.for('sdlc.tests.live-work-items-guard');
const globalState = globalThis as unknown as Record<symbol, GuardState | undefined>;
const state: GuardState = globalState[STATE_KEY] ??= { records: [], installed: false, currentTest: null };

// Captured before the wrappers are installed, so the guard's own lookups are never refused.
const realpathSync = fs.realpathSync.native;
const lstatSync = fs.lstatSync;
const readlinkSync = fs.readlinkSync;

/** The repository root, derived from this module's location so `process.chdir` cannot move it. */
export const guardedRepositoryRoot = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), '..', '..'));
/** The guarded directory: the repository's own, mutable work-item data. */
export const liveWorkItemsDirectory = join(guardedRepositoryRoot, '.docs', 'work-items');

const SDLC_CLI_ENTRY_POINTS = ['bin/cli.js', 'dist/cli/main.js', 'src/cli/main.ts'].map((path) => join(guardedRepositoryRoot, path));
const WORK_ITEMS_SEGMENT = join('.docs', 'work-items');

/** Path-taking fs functions whose second argument is also a path that the call reads or writes. */
const SECOND_PATH_ARGUMENT = new Set(['cp', 'cpSync', 'copyFile', 'copyFileSync', 'rename', 'renameSync', 'link', 'linkSync']);
/** Functions whose first argument is link content rather than a path the call accesses. */
const FIRST_ARGUMENT_NOT_ACCESSED = new Set(['symlink', 'symlinkSync']);
/** Functions that act on a symbolic link itself, so a link that points at the live data is not an access to it. */
const ACTS_ON_LINK = new Set(['lstat', 'lstatSync', 'readlink', 'readlinkSync', 'unlink', 'unlinkSync', 'rm', 'rmSync', 'rename', 'renameSync', 'symlink', 'symlinkSync', 'lchown', 'lchownSync', 'lutimes', 'lutimesSync']);

export class LiveWorkItemAccessError extends Error {
  constructor(readonly access: LiveWorkItemAccess) {
    super(`Tests must not access the repository's own .docs/work-items data: ${access.operation} ${access.path}. Use a temporary repository or a test-owned fixture.`);
    this.name = 'LiveWorkItemAccessError';
  }
}

function isInside(directory: string, path: string): boolean {
  return path === directory || path.startsWith(directory + sep);
}

/**
 * Resolve a path through the symlinks of its deepest existing ancestor. A dangling symlink is
 * followed to its target, so a link to missing live data is still recognised.
 */
function canonical(path: string, depth = 0): string {
  const absolute = resolve(path);
  const missing: string[] = [];
  let current = absolute;
  for (;;) {
    try {
      return join(realpathSync(current), ...missing.reverse());
    } catch {
      const target = depth < 40 ? danglingLinkTarget(current) : null;
      if (target !== null) return canonical(join(target, ...missing.reverse()), depth + 1);
      const parent = dirname(current);
      if (parent === current) return absolute;
      missing.push(basename(current));
      current = parent;
    }
  }
}

function danglingLinkTarget(path: string): string | null {
  try {
    return lstatSync(path).isSymbolicLink() ? resolve(dirname(path), readlinkSync(path)) : null;
  } catch {
    return null;
  }
}

function pathText(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (Buffer.isBuffer(value)) return value.toString();
  if (value instanceof URL && value.protocol === 'file:') return fileURLToPath(value);
  return null;
}

function livePath(value: unknown, base = process.cwd(), followFinalSymlink = true): string | null {
  const text = pathText(value);
  if (text === null || text.length === 0) return null;
  const absolute = isAbsolute(text) ? resolve(text) : resolve(base, text);
  if (isInside(liveWorkItemsDirectory, absolute)) return absolute;
  const resolved = followFinalSymlink ? canonical(absolute) : join(canonical(dirname(absolute)), basename(absolute));
  return isInside(liveWorkItemsDirectory, resolved) ? resolved : null;
}

function refuse(operation: string, path: string): LiveWorkItemAccessError {
  const access = { operation, path };
  state.records.push(access);
  return new LiveWorkItemAccessError(access);
}

function fsViolation(name: string, args: readonly unknown[]): LiveWorkItemAccessError | null {
  const candidates: unknown[] = [];
  if (!FIRST_ARGUMENT_NOT_ACCESSED.has(name)) candidates.push(args[0]);
  if (SECOND_PATH_ARGUMENT.has(name) || FIRST_ARGUMENT_NOT_ACCESSED.has(name)) candidates.push(args[1]);
  for (const candidate of candidates) {
    const path = livePath(candidate, process.cwd(), !ACTS_ON_LINK.has(name));
    if (path !== null) return refuse(name, path);
  }
  return null;
}

type AnyFunction = (...args: unknown[]) => unknown;

const PROMISIFY_CUSTOM = Symbol.for('nodejs.util.promisify.custom');

function copyFunctionProperties(source: AnyFunction, target: AnyFunction): void {
  for (const key of Reflect.ownKeys(source)) {
    if (key === 'length' || key === 'name' || key === 'prototype' || key === PROMISIFY_CUSTOM) continue;
    const descriptor = Object.getOwnPropertyDescriptor(source, key);
    if (descriptor) Object.defineProperty(target, key, { ...descriptor, configurable: true });
  }
  Object.defineProperty(target, 'name', { value: source.name, configurable: true });
}

function isWrappable(name: string, value: unknown): value is AnyFunction {
  return typeof value === 'function' && /^[a-z]/u.test(name) && !name.startsWith('_');
}

function wrapFsNamespace(namespace: Record<string, unknown>, style: 'callback' | 'promise'): void {
  for (const name of Object.keys(namespace)) {
    const original = namespace[name];
    if (!isWrappable(name, original)) continue;
    const wrapped: AnyFunction = function (this: unknown, ...args: unknown[]): unknown {
      const violation = fsViolation(name, args);
      if (violation === null) return Reflect.apply(original, this, args);
      if (style === 'promise') return Promise.reject(violation);
      const callback = args.at(-1);
      if (typeof callback === 'function' && !name.endsWith('Sync')) {
        process.nextTick(callback as AnyFunction, violation);
        return undefined;
      }
      throw violation;
    };
    copyFunctionProperties(original, wrapped);
    const promisified = (original as unknown as Record<symbol, unknown>)[PROMISIFY_CUSTOM];
    if (typeof promisified === 'function') {
      const wrappedPromisified: AnyFunction = function (this: unknown, ...args: unknown[]): unknown {
        const violation = fsViolation(name, args);
        return violation === null ? Reflect.apply(promisified, this, args) : Promise.reject(violation);
      };
      Object.defineProperty(wrapped, PROMISIFY_CUSTOM, { value: wrappedPromisified, configurable: true });
    }
    try {
      namespace[name] = wrapped;
    } catch {
      // Read-only export; leave it untouched.
    }
  }
}

function commandWords(command: unknown): string[] {
  return typeof command === 'string' ? command.split(/\s+/u).filter(Boolean) : [];
}

function optionAfter(words: readonly string[], option: string): string | null {
  const index = words.indexOf(option);
  return index >= 0 && index + 1 < words.length ? words[index + 1]! : null;
}

function childProcessViolation(name: string, file: unknown, args: readonly unknown[], options: unknown): LiveWorkItemAccessError | null {
  // exec and execSync take one shell command line; every other function takes a file and an argument list.
  const takesCommandLine = name === 'exec' || name === 'execSync';
  const words = [...(takesCommandLine ? commandWords(file) : [String(file)]), ...args.map((arg) => String(arg))];
  const description = `${name} ${words.join(' ')}`.trim();
  const cwdOption = options && typeof options === 'object' ? (options as { cwd?: unknown }).cwd : undefined;
  const cwd = pathText(cwdOption) ?? process.cwd();

  const liveCwd = livePath(cwd);
  if (liveCwd !== null) return refuse(description, liveCwd);

  const explicitTarget = optionAfter(words, '-C') ?? optionAfter(words, '--repository-root');
  if (explicitTarget !== null) {
    const liveTarget = livePath(explicitTarget, cwd);
    if (liveTarget !== null) return refuse(description, liveTarget);
  }

  const target = canonical(explicitTarget === null ? cwd : resolve(cwd, explicitTarget));
  if (!isInside(guardedRepositoryRoot, target)) return null;

  for (const word of words) {
    if (livePath(word, target) !== null) return refuse(description, livePath(word, target)!);
    if (word.includes(WORK_ITEMS_SEGMENT)) return refuse(description, resolve(target, word));
  }
  const entryPoint = words.find((word) => SDLC_CLI_ENTRY_POINTS.includes(canonical(resolve(cwd, word))));
  return entryPoint === undefined ? null : refuse(description, liveWorkItemsDirectory);
}

function splitChildProcessArguments(rest: readonly unknown[]): { args: readonly unknown[]; options: unknown } {
  const args = Array.isArray(rest[0]) ? rest[0] as unknown[] : [];
  const options = rest.find((value, index) => (index > 0 || !Array.isArray(value)) && value !== null && typeof value === 'object' && !Array.isArray(value));
  return { args, options };
}

function wrapChildProcess(namespace: Record<string, unknown>): void {
  for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
    const original = namespace[name];
    if (typeof original !== 'function') continue;
    const check = (argumentsList: readonly unknown[]): LiveWorkItemAccessError | null => {
      const [file, ...rest] = argumentsList;
      const { args, options } = splitChildProcessArguments(rest);
      return childProcessViolation(name, file, args, options);
    };
    const wrapped: AnyFunction = function (this: unknown, ...args: unknown[]): unknown {
      const violation = check(args);
      if (violation !== null) throw violation;
      return Reflect.apply(original as AnyFunction, this, args);
    };
    copyFunctionProperties(original as AnyFunction, wrapped);
    const promisified = (original as unknown as Record<symbol, unknown>)[PROMISIFY_CUSTOM];
    if (typeof promisified === 'function') {
      const wrappedPromisified: AnyFunction = function (this: unknown, ...args: unknown[]): unknown {
        const violation = check(args);
        return violation === null ? Reflect.apply(promisified, this, args) : Promise.reject(violation);
      };
      Object.defineProperty(wrapped, PROMISIFY_CUSTOM, { value: wrappedPromisified, configurable: true });
    }
    namespace[name] = wrapped;
  }
}

function install(): void {
  if (state.installed) return;
  state.installed = true;
  wrapFsNamespace(fs.promises as unknown as Record<string, unknown>, 'promise');
  wrapFsNamespace(fs as unknown as Record<string, unknown>, 'callback');
  wrapChildProcess(childProcess as unknown as Record<string, unknown>);
  syncBuiltinESMExports();
}

/** Return and clear the recorded accesses. Only the guard's own tests may call this. */
export function drainLiveWorkItemAccesses(): LiveWorkItemAccess[] {
  return state.records.splice(0);
}

function failureMessage(scope: string, accesses: readonly LiveWorkItemAccess[]): string {
  const lines = accesses.map((access) => `  ${access.operation} ${access.path}`);
  return [`${scope} accessed the repository's own .docs/work-items data; use a temporary repository or a test-owned fixture:`, ...lines].join('\n');
}

install();

beforeEach(() => {
  state.currentTest = expect.getState().currentTestName ?? null;
});

afterEach(() => {
  const accesses = drainLiveWorkItemAccesses();
  const test = state.currentTest ?? 'A test';
  state.currentTest = null;
  if (accesses.length > 0) throw new Error(failureMessage(`Test "${test}"`, accesses));
});

afterAll(() => {
  const accesses = drainLiveWorkItemAccesses();
  if (accesses.length > 0) throw new Error(failureMessage(`Code outside any test in ${expect.getState().testPath ?? 'this file'}`, accesses));
});
