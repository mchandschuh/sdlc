import { execFile } from 'node:child_process';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { runInProcess, type CommandResult } from './in-process.js';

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

async function inOwnProcess(args: readonly string[], environment: NodeJS.ProcessEnv, cwd?: string): Promise<CommandResult> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [script, ...args], { encoding: 'utf8', env: environment, cwd });
    return { status: 0, stdout, stderr };
  } catch (error) {
    const failed = error as { code?: number; stdout?: string; stderr?: string };
    return { status: failed.code ?? 1, stdout: failed.stdout ?? '', stderr: failed.stderr ?? '' };
  }
}

/** Run `<state script> <args>` with exactly the variables of `environment`. Commands started together run one after the other. */
export function runStateCommand(args: readonly string[], environment: NodeJS.ProcessEnv, cwd?: string): Promise<CommandResult> {
  if (OWN_PROCESS.has(args[0] ?? '')) return inOwnProcess(args, environment, cwd);
  return runInProcess(async () => {
    const { runCommandLine } = await import(script) as { runCommandLine(argv: readonly string[]): Promise<number> };
    return runCommandLine(args);
  }, { environment, cwd });
}
