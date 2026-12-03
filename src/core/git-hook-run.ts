import { spawnSync } from 'node:child_process';
import { existsSync, fstatSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The Git hooks `sdlc hook <name>` runs the handler of (WI-0285); the installer writes the same four. */
export const GIT_HOOK_COMMANDS = ['pre-commit', 'pre-push', 'post-merge', 'post-checkout'] as const;
export type GitHookName = (typeof GIT_HOOK_COMMANDS)[number];

/** The most output of a handler that is relayed; a hook prints findings and notices, a few lines. */
const MAX_HANDLER_OUTPUT_BYTES = 64 * 1024 * 1024;

/**
 * The scripts/git_hooks.mjs of the installation this code belongs to: a bundle (`bin/`, `dist/` and `scripts/` side by side)
 * or a source checkout. It is resolved from this module's own location, never from the working directory, so the hooks of a
 * repository bound to a bundle run the checks of that bundle.
 */
export function gitHooksScriptPath(moduleUrl: string = import.meta.url): string {
  return resolve(dirname(fileURLToPath(moduleUrl)), '..', '..', 'scripts', 'git_hooks.mjs');
}

/** Whether standard input is a pipe, a file or a socket: what Git feeds pre-push, and not a terminal or /dev/null. */
function standardInputCarriesData(): boolean {
  try {
    const stat = fstatSync(0);
    return stat.isFIFO() || stat.isFile() || stat.isSocket();
  } catch {
    return false;
  }
}

/** Relay a stream of the handler through the console, without the newline the console adds again. */
function relay(print: (text: string) => void, text: string | null): void {
  if (text !== null && text !== '') print(text.endsWith('\n') ? text.slice(0, -1) : text);
}

/**
 * Run the handler of one Git hook, `node <installation>/scripts/git_hooks.mjs dispatch <name> <args...>`, in the working
 * directory and return its exit status. What the handler prints is relayed, standard output through console.log and
 * standard error through console.error. Standard input reaches pre-push, whose handler reads the ref lines Git feeds it,
 * when Git's arguments (the remote name and URL) are given and it is a pipe or a file; Git gives no input to the other three
 * hooks, and the dispatcher reads its standard input to the end, so these and a pre-push run without arguments get an empty
 * one and never wait for a terminal or for a pipe nobody closes. A handler that ended by a signal, or a script that cannot
 * be started, is status 1 with one line on standard error.
 */
export function runGitHook(name: GitHookName, args: readonly string[], script: string = gitHooksScriptPath()): number {
  if (!existsSync(script)) {
    console.error(`sdlc hook ${name}: the hook handlers ${script} of this installation do not exist; reinstall sdlc.`);
    return 1;
  }
  const input = name === 'pre-push' && args.length > 0 && standardInputCarriesData() ? 'inherit' : 'ignore';
  const result = spawnSync(process.execPath, [script, 'dispatch', name, ...args], {
    cwd: process.cwd(),
    encoding: 'utf8',
    maxBuffer: MAX_HANDLER_OUTPUT_BYTES,
    stdio: [input, 'pipe', 'pipe'],
  });
  relay((text) => console.log(text), result.stdout);
  relay((text) => console.error(text), result.stderr);
  if (result.error) {
    console.error(`sdlc hook ${name}: cannot run ${script}: ${result.error.message}`);
    return 1;
  }
  if (result.status === null) {
    console.error(`sdlc hook ${name}: ${script} ended with signal ${result.signal ?? 'unknown'}.`);
    return 1;
  }
  return result.status;
}

/** The arguments Git passed to the hook: what follows the command path in the parsed positionals, as the text Git wrote. */
export function gitHookArguments(argv: { readonly _?: readonly (string | number)[] }, path: string): string[] {
  return (argv._ ?? []).slice(path.split(' ').length).map(String);
}
