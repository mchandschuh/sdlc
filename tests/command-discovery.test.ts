import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { discoverCommands, enumerateCommandFiles } from '../src/cli/command-discovery.js';
import { main } from '../src/cli/main.js';

const temporaryDirectories: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

const expectedCommandFiles = [
  'cli/commands/bind.command.ts',
  'cli/commands/bootstrap.command.ts',
  'cli/commands/bundle/install.command.ts',
  'cli/commands/bundle/list.command.ts',
  'cli/commands/bundle/pack.command.ts',
  'cli/commands/bundle/prune.command.ts',
  'cli/commands/completion.command.ts',
  'cli/commands/config/show.command.ts',
  'cli/commands/doctor.command.ts',
  'cli/commands/guidelines/show.command.ts',
  'cli/commands/guidelines/validate.command.ts',
  'cli/commands/hook.command.ts',
  'cli/commands/hook/post-checkout.command.ts',
  'cli/commands/hook/post-merge.command.ts',
  'cli/commands/hook/pre-commit.command.ts',
  'cli/commands/hook/pre-push.command.ts',
  'cli/commands/hook/precommit-test-case.command.ts',
  'cli/commands/hook/precommit.command.ts',
  'cli/commands/launch.command.ts',
  'cli/commands/migrate.command.ts',
  'cli/commands/question/answer.command.ts',
  'cli/commands/question/ask.command.ts',
  'cli/commands/question/list.command.ts',
  'cli/commands/question/resolve.command.ts',
  'cli/commands/question/show.command.ts',
  'cli/commands/question/withdraw.command.ts',
  'cli/commands/ref/migrate-task-local-up.command.ts',
  'cli/commands/ref/migrate-work-item-up.command.ts',
  'cli/commands/ref/resolve.command.ts',
  'cli/commands/ref/validate.command.ts',
  'cli/commands/release/check.command.ts',
  'cli/commands/repository/info.command.ts',
  'cli/commands/repository/list.command.ts',
  'cli/commands/skill/install.command.ts',
  'cli/commands/skill/status.command.ts',
  'cli/commands/stat.command.ts',
  'cli/commands/task/data.command.ts',
  'cli/commands/task/linearize.command.ts',
  'cli/commands/task/list.command.ts',
  'cli/commands/task/next.command.ts',
  'cli/commands/task/validate.command.ts',
  'cli/commands/unbind.command.ts',
  'cli/commands/uninstall.command.ts',
  'cli/commands/use.command.ts',
  'cli/commands/version.command.ts',
  'cli/commands/work-item/abandon.command.ts',
  'cli/commands/work-item/accept.command.ts',
  'cli/commands/work-item/amendments.command.ts',
  'cli/commands/work-item/data.command.ts',
  'cli/commands/work-item/dispatch-agents.command.ts',
  'cli/commands/work-item/dispatch.command.ts',
  'cli/commands/work-item/evidence-check.command.ts',
  'cli/commands/work-item/list.command.ts',
  'cli/commands/work-item/new-edit.command.ts',
  'cli/commands/work-item/new.command.ts',
  'cli/commands/work-item/next.command.ts',
  'cli/commands/work-item/paths-check.command.ts',
  'cli/commands/work-item/plan-currency.command.ts',
  'cli/commands/work-item/proof-check.command.ts',
  'cli/commands/work-item/reconsider.command.ts',
  'cli/commands/work-item/reject.command.ts',
  'cli/commands/work-item/start.command.ts',
  'cli/commands/work-item/summary.command.ts',
  'cli/commands/work-item/trace.command.ts',
  'cli/commands/work-item/update-dependents.command.ts',
  'cli/commands/work-item/update-priority.command.ts',
  'cli/commands/work-item/validate.command.ts',
  'cli/commands/work-item/withdraw.command.ts',
];

/**
 * Load every command module through the two-argument `discoverCommands` and compare the first token of its command
 * path with the first path segment of its file below the commands directory (the directory name, or the file name
 * without `.command.<ext>` for a top-level module). Throws one error naming each mismatched module and where it
 * belongs; otherwise returns the number of commands compared.
 */
async function assertCommandLocations(entryUrl: string, schemaRegistryRoot: string): Promise<number> {
  const files = await enumerateCommandFiles(entryUrl);
  const commands = await discoverCommands(entryUrl, { schemaRegistryRoot });
  expect(commands).toHaveLength(files.length);
  const root = join(dirname(fileURLToPath(entryUrl)), 'commands');
  const problems: string[] = [];
  files.forEach((file, index) => {
    const segments = relative(root, file).split(sep);
    const first = commands[index]!.command.trim().split(/\s+/u)[0]!;
    const topLevelName = segments[0]!.replace(/\.command\.(?:ts|js)$/u, '');
    const expected = segments.length > 1 ? segments[0]! : topLevelName;
    if (expected === first) return;
    const modulePath = segments.join('/');
    const extension = modulePath.slice(modulePath.lastIndexOf('.command.') + 1);
    problems.push(`${modulePath}: first command token "${first}" differs from "${expected}"; move it below ${first}/ (or to ${first}.${extension})`);
  });
  if (problems.length > 0) throw new Error(`Command modules outside their command's location:\n${problems.join('\n')}`);
  return files.length;
}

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

  // SDLC-TEST-CASE: WI-0164-10000000_TC-COMMAND-LOCATION-CURRENT
  it('WI-0164-10000000_TC-COMMAND-LOCATION-CURRENT every current command module sits under its command\'s first token', async () => {
    const entry = new URL('../src/cli/main.ts', import.meta.url).href;
    const files = await enumerateCommandFiles(entry);
    expect(files.length).toBeGreaterThan(0);
    await expect(assertCommandLocations(entry, process.cwd())).resolves.toBe(files.length);
  });

  // SDLC-TEST-CASE: WI-0164-10000000_TC-COMMAND-LOCATION-MISPLACED
  it('WI-0164-10000000_TC-COMMAND-LOCATION-MISPLACED a misplaced command module fails the check with its path and expected location', async () => {
    const root = await mkdtemp(join(process.cwd(), '.tmp-command-location-'));
    temporaryDirectories.push(root);
    const source = (command: string): string => `export default () => ({ command: "${command}", describe: "Fixture", builder: (argv) => argv, handler: () => undefined });\n`;
    await mkdir(join(root, 'commands', 'alpha'), { recursive: true });
    await mkdir(join(root, 'commands', 'misc'), { recursive: true });
    await writeFile(join(root, 'commands', 'alpha.command.js'), source('alpha'));
    await writeFile(join(root, 'commands', 'alpha', 'one.command.js'), source('alpha one'));
    await writeFile(join(root, 'commands', 'misc', 'foo.command.js'), source('work-item foo'));
    const entry = pathToFileURL(join(root, 'entry.js')).href;

    const failure = await assertCommandLocations(entry, root).then(() => undefined, (error: unknown) => error as Error);
    expect(failure).toBeInstanceOf(Error);
    const message = failure!.message;
    expect(message).toContain('misc/foo.command.js');
    expect(message).toContain('work-item/');
    expect(message).not.toContain('alpha');
  });
});