import { main } from '../../src/cli/main.js';

// Runs a command in the test's own process as if it had been started with the same arguments, variables and working
// directory: starting Node and loading the program again costs more than most commands themselves. Use a process of its own
// only where the process is what a test checks: its exit, signals, standard input, output passed through from a child,
// commands that run at the same time, or a program other than this checkout's.

export interface CommandResult {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface CommandOptions {
  /** Exactly the variables the command sees. */
  readonly environment: NodeJS.ProcessEnv;
  /** The working directory; the one of the test process by default. */
  readonly cwd?: string;
}

let previous: Promise<unknown> = Promise.resolve();

/** Make the variables of this process exactly `environment`. */
function replaceEnvironment(environment: NodeJS.ProcessEnv): void {
  for (const name of Object.keys(process.env)) if (environment[name] === undefined) delete process.env[name];
  for (const [name, value] of Object.entries(environment)) if (value !== undefined && process.env[name] !== value) process.env[name] = value;
}

async function run(command: () => Promise<number>, options: CommandOptions): Promise<CommandResult> {
  const saved = { environment: { ...process.env }, cwd: process.cwd(), log: console.log, error: console.error };
  let stdout = '';
  let stderr = '';
  try {
    if (options.cwd !== undefined) process.chdir(options.cwd);
    replaceEnvironment(options.environment);
    console.log = (text: string) => { stdout += `${text}\n`; };
    console.error = (text: string) => { stderr += `${text}\n`; };
    return { status: await command(), stdout, stderr };
  } finally {
    console.log = saved.log;
    console.error = saved.error;
    replaceEnvironment(saved.environment);
    process.chdir(saved.cwd);
  }
}

/** Run `command`, which returns its exit status and prints through `console`. Commands started together run one after the other. */
export function runInProcess(command: () => Promise<number>, options: CommandOptions): Promise<CommandResult> {
  const result = previous.then(() => run(command, options));
  previous = result.catch(() => undefined);
  return result;
}

/** `bin/cli.js <args>` of this checkout. */
export function runCliCommand(args: readonly string[], options: CommandOptions): Promise<CommandResult> {
  return runInProcess(() => main(args), options);
}
