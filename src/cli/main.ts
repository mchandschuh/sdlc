import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withCommandSelection } from './command-discovery.js';
import { runDiscoveredCommands } from './command-runner.js';
import { noticeFinding } from '../core/repository-notice.js';
import { runInSelectedRepository, selectRepository } from '../core/repository-selection.js';

const packagePath = resolve(dirname(fileURLToPath(import.meta.url)), '../../package.json');
const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

async function version(): Promise<string> {
  const packageJson = JSON.parse(await readFile(packagePath, 'utf8')) as { version: string };
  return packageJson.version;
}

export async function main(args: readonly string[] = process.argv.slice(2)): Promise<number> {
  try {
    // WI-0138: a leading `--repository <name>` is taken off before the runner sees the arguments, and the
    // rest run with the registered repository as the start of every repository lookup.
    const selection = await selectRepository(args);
    const commandArgs = selection ? selection.args : args;
    const currentVersion = await version();
    // The version needs no command: answering here spares loading every command module.
    if (commandArgs.length === 1 && (commandArgs[0] === '--version' || commandArgs[0] === '-v')) {
      console.log(currentVersion);
      return 0;
    }
    const notice = await noticeFinding(commandArgs, selection?.root ?? process.cwd());
    if (notice !== undefined) console.error(notice.message);
    if (notice?.severity === 'error') return 1;
    // Import only the command modules this invocation can select; see withCommandSelection.
    const run = () => withCommandSelection(import.meta.url, commandArgs, () => runDiscoveredCommands(commandArgs, import.meta.url, packageRoot, currentVersion));
    return await (selection ? runInSelectedRepository(selection.root, run) : run()) ?? 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Command failed');
    return 1;
  }
}
