import { spawn } from 'node:child_process';
import { constants as osConstants } from 'node:os';
import { access, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { BUNDLE_MANIFEST, resolveBundleHome } from './bundle-install.js';
import { checkoutRefusal, namedCheckout } from './checkout-binding.js';
import { BINDING_PATH, bundleDirectory, isCheckoutSdlc, readBinding, type RepositoryBinding } from './repository-binding.js';
import { repositoryStartingDirectory } from './repository-selection.js';

/** `sdlc launch` (WI-0331): run the `scripts/launch.mjs` of the bundle or checkout (WI-0367) the repository is bound to. See README.md, section "Launch". */

/** The signals `sdlc launch` forwards to the launcher process. */
export const FORWARDED_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT'] as const;

export interface RepositoryOption {
  /** How many times `--repository` was given before a `--`. */
  readonly count: number;
  /** The value of the first `--repository`, undefined when there is none or it has no value. */
  readonly value: string | undefined;
  /** Whether a `--repository` was given without a value. */
  readonly missingValue: boolean;
}

/** Read `--repository <path>` and `--repository=<path>` in the tokens before `--`; the tokens themselves are never changed. */
export function repositoryOption(tokens: readonly string[]): RepositoryOption {
  let count = 0;
  let value: string | undefined;
  let missingValue = false;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token === '--') break;
    if (token === '--repository') {
      count += 1;
      const next = tokens[index + 1];
      if (next === undefined || next === '--') missingValue = true;
      else {
        value ??= next;
        index += 1;
      }
    } else if (token.startsWith('--repository=')) {
      count += 1;
      const text = token.slice('--repository='.length);
      if (text === '') missingValue = true;
      else value ??= text;
    }
  }
  return { count, value, missingValue };
}

/**
 * The arguments after the command word `launch`, in the order they were given. `argv` is the process argument vector: its leading
 * arguments are the optional `--repository <name>` of the shim form and then `launch`. When it does not have that shape (an in-process
 * call), the arguments are rebuilt from the parsed options.
 */
export function launchArguments(processArguments: readonly string[], rebuilt: () => string[]): string[] {
  const tokens = processArguments.slice(2);
  const offset = tokens[0] === '--repository' ? 2 : 0;
  if (tokens[offset] === 'launch') return tokens.slice(offset + 1);
  return rebuilt();
}

export interface LaunchRefusal {
  readonly code: 1 | 2 | 3;
  readonly line: string;
}

export interface LaunchPlan {
  readonly script: string;
  /** The bound bundle; absent for a checkout binding. */
  readonly id?: string;
  readonly home: string;
  /** The working directory of the launcher: the repository a leading `--repository <name>` selected, otherwise the caller's directory. */
  readonly cwd: string;
}

/** The nearest `.sdlc/binding.json` at or above `directory`: its root and `sdlc` member, or undefined when there is none. */
async function nearestBinding(directory: string): Promise<{ readonly root: string; readonly sdlc: RepositoryBinding['sdlc'] } | undefined> {
  for (let current = directory; ; current = dirname(current)) {
    const reading = await readBinding(current);
    if (reading.status === 'bound') return { root: current, sdlc: reading.binding.sdlc };
    if (dirname(current) === current) return undefined;
  }
}

/**
 * Resolve what to run for the arguments: the launcher script of the bound bundle, or the refusal that starts nothing. The repository is
 * the one a leading `sdlc --repository <name>` selected (WI-0138), otherwise the working directory; a `--repository <path>` of the launcher
 * is a path-valued argument and keeps resolving against the caller's working directory.
 */
export async function planLaunch(tokens: readonly string[], start: string = repositoryStartingDirectory(), home: string = resolveBundleHome()): Promise<LaunchPlan | LaunchRefusal> {
  const option = repositoryOption(tokens);
  if (option.count > 1) return { code: 2, line: 'sdlc: --repository was given twice; fix: give it once, as in sdlc launch --repository <path>' };
  if (option.missingValue) return { code: 2, line: 'sdlc: --repository needs a path; fix: sdlc launch --repository <path>' };
  const directory = option.value === undefined ? start : resolve(process.cwd(), option.value);
  const status = await stat(directory).catch(() => undefined);
  if (status === undefined || !status.isDirectory()) return { code: 1, line: `sdlc: ${directory} is not a directory; fix: sdlc launch --repository <path of a bound repository>` };
  const oneLine = (error: unknown): string => (error instanceof Error ? error.message : String(error)).replace(/\s+/gu, ' ').trim();
  let binding: Awaited<ReturnType<typeof nearestBinding>>;
  try {
    binding = await nearestBinding(directory);
  } catch (error) {
    return { code: 1, line: `sdlc: ${oneLine(error)}; fix: restore ${BINDING_PATH} with git, or bind the repository: sdlc bind <id>` };
  }
  if (binding === undefined) return { code: 3, line: `sdlc: no sdlc binding for ${directory}; fix: sdlc bind` };
  // With a `--repository <path>` the launcher gets the caller's directory, so that it resolves the path as this command did.
  const cwd = option.value === undefined ? start : process.cwd();
  if (isCheckoutSdlc(binding.sdlc)) {
    // WI-0367: the launcher of the checkout, only when the checkout can run and is approved for this repository; the shim refuses with the same line.
    const named = namedCheckout(binding.root, binding.sdlc.directory);
    let refusal: string | undefined;
    try {
      refusal = await checkoutRefusal(named, home);
    } catch (error) {
      refusal = oneLine(error);
    }
    if (refusal !== undefined) return { code: 1, line: `sdlc: ${refusal}` };
    return { script: join(named.directory, 'scripts', 'launch.mjs'), home, cwd };
  }
  const { id } = binding.sdlc;
  const bundle = bundleDirectory(home, id);
  const script = join(bundle, 'scripts', 'launch.mjs');
  const installed = await access(join(bundle, BUNDLE_MANIFEST)).then(() => access(script)).then(() => true, () => false);
  if (!installed) {
    const init = await access(join(directory, 'scripts', 'init.mjs')).then(() => true, () => false);
    return { code: 1, line: `sdlc: bundle ${id} is not installed in ${home}; fix: ${init ? 'eval "$(node scripts/init.mjs)"' : 'sdlc bundle install --bundle <directory>'}` };
  }
  return { script, id, home, cwd };
}

/**
 * Start the launcher with the terminal inherited, forward the signals, and return its exit status. When the launcher dies by a signal
 * this process ends by the same signal, so the parent shell sees 128 plus its number; the function then never returns.
 */
export function runLauncher(script: string, tokens: readonly string[], cwd: string = process.cwd()): Promise<number> {
  return new Promise((done) => {
    const child = spawn(process.execPath, [script, ...tokens], { stdio: 'inherit', cwd });
    const handlers = FORWARDED_SIGNALS.map((signal) => {
      const handler = (): void => {
        child.kill(signal);
      };
      process.on(signal, handler);
      return [signal, handler] as const;
    });
    const release = (): void => {
      for (const [signal, handler] of handlers) process.off(signal, handler);
    };
    child.on('error', (error) => {
      release();
      console.error(`sdlc: cannot run ${script}: ${error.message}; fix: reinstall the bundle (sdlc bundle install --bundle <directory>)`);
      done(1);
    });
    child.on('exit', (code, signal) => {
      release();
      if (signal === null) {
        done(code ?? 1);
        return;
      }
      // The launcher died by a signal: end by the same one. The status is then what the shell computes; the timer is the fallback.
      process.kill(process.pid, signal);
      setTimeout(() => process.exit(128 + (osConstants.signals[signal] ?? 1)), 1000);
    });
  });
}
