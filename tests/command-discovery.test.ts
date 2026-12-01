import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { discoverCommands, enumerateCommandFiles } from '../src/cli/command-discovery.js';
import { main } from '../src/cli/main.js';

const temporaryDirectories: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

const expectedCommandFiles = [
  'cli/commands/guidelines/validate.command.ts',
  'cli/commands/hook.command.ts',
  'cli/commands/hook/precommit-test-case.command.ts',
  'cli/commands/hook/precommit.command.ts',
  'cli/commands/question/list.command.ts',
  'cli/commands/question/show.command.ts',
  'cli/commands/ref/migrate-task-local-up.command.ts',
  'cli/commands/ref/migrate-work-item-up.command.ts',
  'cli/commands/ref/resolve.command.ts',
  'cli/commands/ref/validate.command.ts',
  'cli/commands/repository/info.command.ts',
  'cli/commands/stat.command.ts',
  'cli/commands/task/data.command.ts',
  'cli/commands/task/linearize.command.ts',
  'cli/commands/task/list.command.ts',
  'cli/commands/task/next.command.ts',
  'cli/commands/task/validate.command.ts',
  'cli/commands/work-item/abandon.command.ts',
  'cli/commands/work-item/amendments.command.ts',
  'cli/commands/work-item/data.command.ts',
  'cli/commands/work-item/dispatch.command.ts',
  'cli/commands/work-item/list.command.ts',
  'cli/commands/work-item/new-edit.command.ts',
  'cli/commands/work-item/new.command.ts',
  'cli/commands/work-item/next.command.ts',
  'cli/commands/work-item/start.command.ts',
  'cli/commands/work-item/summary.command.ts',
  'cli/commands/work-item/trace.command.ts',
  'cli/commands/work-item/update-dependents.command.ts',
  'cli/commands/work-item/update-priority.command.ts',
  'cli/commands/work-item/validate.command.ts',
  'cli/commands/work-item/withdraw.command.ts',
];

describe('dynamic command discovery', () => {
  // SDLC-TEST-CASE: WI-0044-10000000_TC-COMMAND-DISCOVERY
  it('WI-0044-10000000_TC-COMMAND-DISCOVERY enumerates current command modules deterministically', async () => {
    const files = await enumerateCommandFiles(new URL('../src/cli/main.ts', import.meta.url).href);
    expect(files.map((file) => file.replaceAll('\\', '/').split('/src/').at(-1))).toEqual(expectedCommandFiles);
  });

  // SDLC-TEST-CASE: WI-0045-10000000_TC-COMMAND-DISCOVERY
  it('WI-0045-10000000_TC-COMMAND-DISCOVERY enumerates current command modules deterministically and exposes both data commands through help', async () => {
    const files = await enumerateCommandFiles(new URL('../src/cli/main.ts', import.meta.url).href);
    expect(files.map((file) => file.replaceAll('\\', '/').split('/src/').at(-1))).toEqual(expectedCommandFiles);

    const commands = await discoverCommands(new URL('../src/cli/main.ts', import.meta.url).href, { schemaRegistryRoot: process.cwd() });
    const paths = commands.map((command) => command.command);
    expect(paths).toContain('work-item data');
    expect(paths).toContain('task data');

    const help = async (args: readonly string[]): Promise<string> => {
      const output: string[] = [];
      const log = vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => { output.push(values.join(' ')); });
      try {
        await expect(main(args), args.join(' ')).resolves.toBe(0);
      } finally {
        log.mockRestore();
      }
      return output.join('\n');
    };
    expect(await help(['work-item', '--help'])).toMatch(/sdlc work-item data\s/u);
    expect(await help(['task', '--help'])).toMatch(/sdlc task data\s/u);
    const workItemDataHelp = await help(['work-item', 'data', '--help']);
    for (const option of ['--work-item', '--path', '--repository-root', '--json']) expect(workItemDataHelp).toContain(option);
    const taskDataHelp = await help(['task', 'data', '--help']);
    for (const option of ['--task', '--path', '--repository-root', '--json']) expect(taskDataHelp).toContain(option);
  });

  it('loads valid descriptors and rejects duplicate command paths', async () => {
    const root = await mkdtemp(join(process.cwd(), '.tmp-command-discovery-'));
    temporaryDirectories.push(root);
    await mkdir(join(root, 'commands', 'nested'), { recursive: true });
    const valid = 'export default () => ({ command: "alpha one", describe: "Alpha", builder: (argv) => argv, handler: () => undefined });\n';
    await writeFile(join(root, 'commands', 'nested', 'one.command.js'), valid);
    const commands = await discoverCommands(pathToFileURL(join(root, 'entry.js')).href, { schemaRegistryRoot: root });
    expect(commands.map((command) => command.command)).toEqual(['alpha one']);

    await writeFile(join(root, 'commands', 'two.command.js'), valid);
    await expect(discoverCommands(pathToFileURL(join(root, 'entry.js')).href, { schemaRegistryRoot: root }))
      .rejects.toThrowError('Duplicate command path: alpha one');
  });
});