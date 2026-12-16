import { execFile } from 'node:child_process';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

// Runs commands of .claude/scripts/sdlc-orchestrator-state.mjs for tests that only need a command's exit status, its output
// and what it wrote. The command runs in the test's own process, through the script's `runCommandLine`: starting Node and
// loading the script again costs more than most commands themselves, and the tests run several hundred of them.

const execFileAsync = promisify(execFile);
const script = resolve(import.meta.dirname, '..', '..', '.claude', 'scripts', 'sdlc-orchestrator-state.mjs');

/**
 * Commands that get a process of their own: they read standard input, pass a child's output through to their own, or take
 * turns, forward signals and are recognized by their process id.
 */
const OWN_PROCESS = new Set(['handoff', 'validate', 'gate-run', 'primary-gates', 'primary-gates-rerun', 'primary-gates-verify', 'primary-gates-verify-run']);

export interface StateCommandResult {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

let previous: Promise<unknown> = Promise.resolve();

async function inOwnProcess(args: readonly string[], environment: NodeJS.ProcessEnv): Promise<StateCommandResult> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [script, ...args], { encoding: 'utf8', env: environment });
    return { status: 0, stdout, stderr };
  } catch (error) {
    const failed = error as { code?: number; stdout?: string; stderr?: string };
    return { status: failed.code ?? 1, stdout: failed.stdout ?? '', stderr: failed.stderr ?? '' };
  }
}

/** Make the variables of this process exactly `environment`. */
function replaceEnvironment(environment: NodeJS.ProcessEnv): void {
  for (const name of Object.keys(process.env)) if (environment[name] === undefined) delete process.env[name];
  for (const [name, value] of Object.entries(environment)) if (value !== undefined && process.env[name] !== value) process.env[name] = value;
}

async function inThisProcess(args: readonly string[], environment: NodeJS.ProcessEnv): Promise<StateCommandResult> {
  const { runCommandLine } = await import(script) as { runCommandLine(argv: readonly string[]): Promise<number> };
  const saved = { environment: { ...process.env }, log: console.log, error: console.error };
  let stdout = '';
  let stderr = '';
  try {
    replaceEnvironment(environment);
    console.log = (text: string) => { stdout += `${text}\n`; };
    console.error = (text: string) => { stderr += `${text}\n`; };
    return { status: await runCommandLine(args), stdout, stderr };
  } finally {
    replaceEnvironment(saved.environment);
    console.log = saved.log;
    console.error = saved.error;
  }
}

/** Run `<state script> <args>` with exactly the variables of `environment`. Commands started together run one after the other. */
export function runStateCommand(args: readonly string[], environment: NodeJS.ProcessEnv): Promise<StateCommandResult> {
  if (OWN_PROCESS.has(args[0] ?? '')) return inOwnProcess(args, environment);
  const result = previous.then(() => inThisProcess(args, environment));
  previous = result.catch(() => undefined);
  return result;
}
