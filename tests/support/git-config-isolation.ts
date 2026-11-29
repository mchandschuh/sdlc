/**
 * Vitest setup file: isolate every Git process the suite starts from the invoking user's
 * global and system Git configuration.
 *
 * Git finds its global configuration through HOME (`~/.gitconfig`) and XDG_CONFIG_HOME
 * (`$XDG_CONFIG_HOME/git/config`). Both point at an empty directory under the system temporary
 * directory, so Git started by a test, by the code under test through simple-git, and by a
 * spawned CLI or hook process that inherits the environment reads no global configuration.
 * GIT_CONFIG_NOSYSTEM=1 makes Git started with this environment skip the system configuration.
 *
 * simple-git removes every ambient GIT_* variable from the processes it starts, so
 * GIT_CONFIG_NOSYSTEM reaches only Git started directly with this environment; Git started
 * through simple-git still reads the system configuration compiled into Git. GIT_CONFIG_GLOBAL
 * is deliberately not set: it outranks HOME for Git started directly, so a test that sets its
 * own temporary HOME would no longer control its global configuration. An ambient
 * GIT_CONFIG_GLOBAL or GIT_CONFIG_SYSTEM is removed for the same reason.
 *
 * The variables are set when a test file starts and are not reasserted per test, so tests that
 * change and restore them keep control of their environment. The directory is removed after
 * the file's tests; Vitest usually ends its workers with a signal, so an exit handler would not run.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll } from 'vitest';

/** Variables this module sets for the test process and every process it starts. */
export const GIT_CONFIG_ISOLATION_VARIABLES = ['HOME', 'XDG_CONFIG_HOME', 'GIT_CONFIG_NOSYSTEM'] as const;
/** Ambient variables this module removes, because they would bypass the isolated HOME. */
export const GIT_CONFIG_REMOVED_VARIABLES = ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM'] as const;

interface IsolationState {
  readonly home: string;
}

const STATE_KEY = Symbol.for('sdlc.tests.git-config-isolation');
const globalState = globalThis as unknown as Record<symbol, IsolationState | undefined>;

function isolate(): IsolationState {
  const home = mkdtempSync(join(tmpdir(), 'sdlc-test-git-home-'));
  const configHome = join(home, '.config');
  mkdirSync(configHome);
  process.env.HOME = home;
  process.env.XDG_CONFIG_HOME = configHome;
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  for (const name of GIT_CONFIG_REMOVED_VARIABLES) delete process.env[name];
  return { home };
}

/** The empty temporary HOME of the current test file. */
export const isolatedGitHome = (globalState[STATE_KEY] ??= isolate()).home;

afterAll(() => {
  const state = globalState[STATE_KEY];
  globalState[STATE_KEY] = undefined;
  if (state !== undefined) rmSync(state.home, { recursive: true, force: true });
});
