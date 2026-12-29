/**
 * WI-0060 help suite: help metadata, golden help text, bidirectional accuracy against the parsers and the
 * characterization rows, layout, width independence, side effects, bare groups, and the coverage guard, with
 * negative cases on synthetic descriptors. The row table and its captured literals come from
 * tests/support/cli-command-fixture.ts; rows are re-run here in this file's own fixtures.
 *
 * The WI-0060 static imports of src/ are limited to modules present at its implementation base; src/cli/help.ts is
 * imported only dynamically: inside TC-LAYOUT-SECTIONS, after that test's assertions on the real help, and by
 * `golden` for the section table of the root help (WI-0326). The golden files of the root and of the groups hold no
 * entry, so `golden` builds their entries with tests/support/cli-help-listing.ts.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CommandHelp, SdlcCommandHelp, SdlcCommandModule } from '../src/cli/command-types.js';
import {
  CAPTURED_ROWS,
  FACADE_GROUPS,
  INFORMATIONAL_GROUPS,
  PACKAGE_ROOT,
  capturedUsageCount,
  characterizationRows,
  commandGroups,
  copyCliRepository,
  createCliRepository,
  createStagedMarkerRepository,
  discoverCliModules,
  expandedCommandPaths,
  hasCapturedOutput,
  helpTokenRows,
  helpTriggerRows,
  parserConfiguration,
  removeCliFixture,
  repositorySnapshot,
  runCli,
  runRow,
  type CliFixture,
  type CliRow,
} from './support/cli-command-fixture.js';
import {
  YARGS_FRAGMENTS,
  coverageFindings,
  documentedExitCodes,
  exampleFindings,
  examplesOf,
  goldenFileName,
  listedPaths,
  listingFindings,
  literalReferenceFindings,
  metadataFindings,
  optionDriftFindings,
  plainTextFindings,
  sectionOrderFindings,
  usageBlockOf,
  type MetadataEntry,
} from './support/cli-help-checks.js';
import { expectedListingHelp, listedBy } from './support/cli-help-listing.js';

const execFileAsync = promisify(execFile);
const LONG = 600_000;
const GOLDEN_DIRECTORY = join(PACKAGE_ROOT, 'tests', 'fixtures', 'cli-help');

let cli: CliFixture | undefined;
let modules: readonly SdlcCommandModule[] = [];
let moduleNames: readonly string[] = [];
let paths: readonly string[] = [];
let groups: readonly string[] = [];

beforeAll(async () => {
  modules = await discoverCliModules();
  moduleNames = modules.map((module) => module.command);
  paths = expandedCommandPaths(moduleNames);
  groups = commandGroups(moduleNames);
  cli = await createCliRepository('sdlc-wi0060-help-');
}, LONG);

afterAll(async () => {
  await removeCliFixture(cli);
});

/** The invocation that prints the help of a target: `root`, a group, or an expanded path. */
function helpArguments(target: string): string[] {
  if (target === 'root') return ['--help'];
  return [...target.split(' '), '--help'];
}

/** Every help target: the root, every group, and every expanded path. */
function helpTargets(): string[] {
  return ['root', ...groups, ...paths];
}

async function helpText(target: string, fixture: CliFixture = cli!, environment: Readonly<Record<string, string | undefined>> = {}): Promise<string> {
  const run = await runCli(fixture, helpArguments(target), environment);
  return run.stdout.join('\n');
}

async function golden(target: string): Promise<string | undefined> {
  const read = (file: string): Promise<string | undefined> => readFile(join(GOLDEN_DIRECTORY, file), 'utf8').catch(() => undefined);
  const text = await read(goldenFileName(target));
  if (text === undefined || (target !== 'root' && !groups.includes(target))) return text;
  const sections = target === 'root' ? (await import('../src/cli/help.js')).ROOT_HELP_SECTIONS : undefined;
  const expected = await expectedListingHelp(text, listedBy(target, paths, groups), read, sections);
  if (expected.findings.length > 0) throw new Error(`${goldenFileName(target)}: ${JSON.stringify(expected.findings)}`);
  return expected.text;
}

/** The help metadata of an expanded path or facade group, as its module declares it. */
function metadataOf(path: string): SdlcCommandHelp | undefined {
  return modules.find((candidate) => candidate.command === path)?.help;
}

function commandMetadata(path: string): CommandHelp {
  const help = metadataOf(path);
  expect(help?.kind, `command metadata of ${path}`).toBe('command');
  return help as CommandHelp;
}

/** Recursive listing with file hashes, for side-effect checks of a directory. */
async function directoryState(directory: string, root = directory): Promise<Record<string, string>> {
  const state: Record<string, string> = {};
  for (const entry of (await readdir(directory, { withFileTypes: true })).sort((left, right) => left.name.localeCompare(right.name))) {
    const path = join(directory, entry.name);
    const key = relative(root, path);
    if (entry.isDirectory()) {
      state[`${key}/`] = 'directory';
      Object.assign(state, await directoryState(path, root));
    } else state[key] = entry.isFile() ? createHash('sha256').update(await readFile(path)).digest('hex') : 'other';
  }
  return state;
}

function rowsWithOutput(rows: readonly CliRow[]): CliRow[] {
  return rows.filter((row) => row.kind !== 'help' && row.kind !== 'version' && CAPTURED_ROWS[row.id] !== undefined);
}

describe('WI-0060 help metadata', () => {
  // SDLC-TEST-CASE: WI-0060-10000000_TC-METADATA-COMPLETE
  it('WI-0060-10000000_TC-METADATA-COMPLETE declares complete help metadata for every command path', () => {
    const facades = modules.filter((module) => module.help?.kind === 'group').map((module) => module.command).sort();
    expect(facades).toEqual([...FACADE_GROUPS].sort());
    for (const facade of facades) expect(paths.some((path) => path.startsWith(`${facade} `)), facade).toBe(true);

    const expanded = modules.filter((module) => module.help?.kind !== 'group').map((module) => module.command).sort();
    expect(expanded).toEqual([...paths]);
    expect(paths.length).toBe(moduleNames.length - FACADE_GROUPS.length);
    for (const path of paths) expect(metadataOf(path)?.path, path).toBe(path);

    const entries: MetadataEntry[] = [
      ...paths.map((path) => ({ path, kind: 'command' as const, help: metadataOf(path) })),
      ...FACADE_GROUPS.map((path) => ({ path, kind: 'group' as const, help: metadataOf(path) })),
    ];
    expect(metadataFindings(entries)).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0060-10000000_TC-METADATA-CHECK-NEGATIVE
  it('WI-0060-10000000_TC-METADATA-CHECK-NEGATIVE reports missing or weak help metadata', () => {
    const command = (path: string, summary: string, examples = [`sdlc ${path}`], exitStatuses = [{ code: 0, description: 'Done.' }]): CommandHelp => ({
      kind: 'command', path, summary, options: [], examples, exitStatuses,
    });
    const entries: MetadataEntry[] = [
      { path: 'alpha none', kind: 'command', help: undefined },
      { path: 'alpha empty', kind: 'command', help: command('alpha empty', '  ') },
      { path: 'alpha one', kind: 'command', help: command('alpha one', 'Repeat the same summary.') },
      { path: 'alpha two', kind: 'command', help: command('alpha two', 'Repeat the same summary.') },
      { path: 'alpha group', kind: 'command', help: command('alpha group', 'alpha commands') },
      { path: 'alpha unexampled', kind: 'command', help: command('alpha unexampled', 'Run without examples.', []) },
      { path: 'alpha silent', kind: 'command', help: command('alpha silent', 'Run without exit statuses.', ['sdlc alpha silent'], []) },
      { path: 'alpha valid', kind: 'command', help: command('alpha valid', 'Run a valid synthetic command.') },
    ];
    const findings = metadataFindings(entries);
    // Six violating descriptors, six findings: a duplicated summary is reported on the path that repeats it.
    expect(findings.map((finding) => `${finding.path}:${finding.rule}`)).toEqual([
      'alpha none:missing-metadata',
      'alpha empty:empty-summary',
      'alpha two:duplicate-summary',
      'alpha group:group-commands-summary',
      'alpha unexampled:no-example',
      'alpha silent:no-exit-status',
    ]);
    expect(findings.filter((finding) => finding.path === 'alpha valid' || finding.path === 'alpha one')).toEqual([]);
  });
});

describe('WI-0060 help origin', () => {
  // SDLC-TEST-CASE: WI-0060-10000000_TC-NO-YARGS-HELP-TEXT
  it('WI-0060-10000000_TC-NO-YARGS-HELP-TEXT renders no yargs-generated help text', async () => {
    const matches: string[] = [];
    for (const target of helpTargets()) {
      const text = await helpText(target);
      expect(text.length, target).toBeGreaterThan(0);
      for (const fragment of YARGS_FRAGMENTS) if (text.includes(fragment)) matches.push(`${target}: ${fragment}`);
    }
    expect(matches).toEqual([]);
  }, LONG);

  // SDLC-TEST-CASE: WI-0060-10000000_TC-ERROR-USAGE-MATCHES-HELP
  it('WI-0060-10000000_TC-ERROR-USAGE-MATCHES-HELP prints error-path usage blocks equal to the help usage block', async () => {
    const rows = rowsWithOutput([...characterizationRows(), ...helpTriggerRows(moduleNames)]).filter((row) => {
      const count = capturedUsageCount(CAPTURED_ROWS[row.id]!);
      return count.stdout + count.stderr > 0;
    });
    expect(rows.length).toBeGreaterThan(0);
    const problems: string[] = [];
    for (const row of rows) {
      const captured = CAPTURED_ROWS[row.id]!;
      const result = await runRow(row, { cli: cli! });
      if (result.run.code !== captured.code) problems.push(`${row.id}: exit ${result.run.code}`);
      const expected = usageBlockOf(await helpText(row.path));
      for (const stream of ['stdout', 'stderr'] as const) {
        const entries = result.run[stream].filter((entry) => entry.startsWith('Usage: sdlc '));
        if (entries.length !== capturedUsageCount(captured)[stream]) problems.push(`${row.id}: ${entries.length} usage entries on ${stream}`);
        for (const entry of entries) {
          const block = usageBlockOf(entry);
          if (block !== expected) problems.push(`${row.id}: ${JSON.stringify(block)} != ${JSON.stringify(expected)}`);
          for (const fragment of YARGS_FRAGMENTS) if (entry.includes(fragment)) problems.push(`${row.id}: ${fragment}`);
        }
      }
    }
    expect(problems).toEqual([]);
  }, LONG);

  // SDLC-TEST-CASE: WI-0060-10000000_TC-NO-NODEJS-COMMON-CLI
  it('WI-0060-10000000_TC-NO-NODEJS-COMMON-CLI imports no CLI code of the shared Node.js package', async () => {
    const needle = ['nodejs', 'common'].join('-');
    const allowed = [['src', 'core', 'configuration.ts'].join('/'), ['src', 'types', `${needle}.d.ts`].join('/')];
    const files: Array<{ path: string; content: string }> = [];
    const collect = async (directory: string): Promise<void> => {
      for (const entry of await readdir(join(PACKAGE_ROOT, directory), { withFileTypes: true })) {
        const path = `${directory}/${entry.name}`;
        if (entry.isDirectory()) await collect(path);
        else if (entry.isFile()) files.push({ path, content: await readFile(join(PACKAGE_ROOT, path), 'utf8') });
      }
    };
    await collect('src');
    await collect('tests');
    expect(files.length).toBeGreaterThan(0);
    expect(literalReferenceFindings(files, needle, allowed)).toEqual([]);
    // A planted reference in a copy of one scanned file is reported.
    const planted = files.map((file) => file.path === 'src/cli/main.ts' ? { ...file, content: `${file.content}\nimport '${needle}/cli';\n` } : file);
    expect(literalReferenceFindings(planted, needle, allowed)).toEqual([{ path: 'src/cli/main.ts', rule: 'literal-reference' }]);
  });
});

/**
 * Commands whose exit status 0 needs an installed bundle (WI-0290): a row runs the source CLI in this process, which they
 * refuse with exit status 1, so their listing row is a refusal and their exit status 0 is proven by tests/install/WI-0290.test.ts
 * (`launch`, WI-0331: it runs the launcher of an installed bundle, proven by tests/install/WI-0331-launch.test.ts).
 * `completion` is listed for another reason (WI-0302): its success row would capture the whole script as a literal, so its
 * listing row is a refusal and its exit status 0 is proven by tests/cli-help/WI-0302.test.ts.
 */
const INSTALLED_BUNDLE_ONLY = new Set(['migrate', 'completion', 'launch', 'version']);

describe('WI-0060 help accuracy', () => {
  // SDLC-TEST-CASE: WI-0060-10000000_TC-OPTIONS-MATCH-PARSER
  it('WI-0060-10000000_TC-OPTIONS-MATCH-PARSER documents exactly the options each parser registers', async () => {
    const version = '0.0.0-help';
    const findings: string[] = [];
    for (const path of paths) {
      const module = modules.find((candidate) => candidate.command === path)!;
      const help = metadataOf(path);
      if (help?.kind !== 'command') {
        findings.push(`${path}: no command metadata`);
        continue;
      }
      const registered = parserConfiguration(module, version);
      for (const finding of optionDriftFindings(path, registered, help, await helpText(path))) findings.push(`${finding.path}: ${finding.rule} ${finding.detail ?? ''}`);
    }
    expect(findings).toEqual([]);
  }, LONG);

  // SDLC-TEST-CASE: WI-0060-10000000_TC-OPTION-DRIFT-NEGATIVE
  it('WI-0060-10000000_TC-OPTION-DRIFT-NEGATIVE reports options documented but not registered and registered but not documented', () => {
    const base: CommandHelp = {
      kind: 'command',
      path: 'alpha run',
      summary: 'Run the synthetic alpha command.',
      options: [
        { name: 'name', type: 'string', placeholder: 'name', description: 'Name.', required: true },
        { name: 'json', type: 'boolean', default: false, description: 'JSON.' },
      ],
      examples: ['sdlc alpha run --name n'],
      exitStatuses: [{ code: 0, description: 'Done.' }],
    };
    const registered = {
      command: 'alpha run', keys: ['help', 'json', 'name', 'version'], aliases: { help: ['h'], version: ['v'] },
      types: { help: 'boolean', json: 'boolean', name: 'string', version: 'boolean' }, defaults: { json: false }, demanded: [], positionals: [],
    };
    const text = (usage: string): string => [
      usage, '', 'Run the synthetic alpha command.', '', 'Options:',
      '  --name <name>  Name. Required.', '  --json         JSON. Default: false.', '  -h, --help     Show this help.', '  -v, --version  Show the sdlc version.',
    ].join('\n');
    const good = text('Usage: sdlc alpha run --name <name> [--json]');
    const run = (help: CommandHelp, parser = registered, rendered = good): string[] => optionDriftFindings('alpha run', parser, help, rendered).map((finding) => `${finding.rule} ${finding.detail ?? ''}`.trim());
    expect(run(base)).toEqual([]);
    expect(run({ ...base, options: [...base.options, { name: 'extra', type: 'boolean', description: 'Extra.' }] }, registered, good.replace('[--json]', '[--json] [--extra]').replace('  -h, --help', '  --extra        Extra.\n  -h, --help')))
      .toEqual(['documented-not-registered --extra']);
    expect(run(base, { ...registered, keys: [...registered.keys, 'hidden'], types: { ...registered.types, hidden: 'string' } })).toEqual(['registered-not-documented --hidden']);
    expect(run(base, { ...registered, types: { ...registered.types, name: 'number' } })).toEqual(['type-mismatch --name: string != number']);
    expect(run(base, { ...registered, defaults: { json: true } })).toEqual(['default-mismatch --json: false != true']);
    expect(run(base, registered, text('Usage: sdlc alpha run --name <name>'))).toEqual(['synopsis-omission --json']);

    // A `<name>` positional the builder declares is not an option.
    const positional = parserConfiguration({
      command: 'alpha <name>',
      describe: 'Run the synthetic positional command.',
      builder: (argv) => argv.positional('name', { type: 'string' }).option('json', { type: 'boolean', default: false }),
      handler: () => 0,
    }, '0.0.0-help');
    expect(positional.positionals).toEqual(['name']);
    expect(optionDriftFindings('alpha <name>', positional, { ...base, path: 'alpha <name>', options: [base.options[1]!] }, text('Usage: sdlc alpha <name> [--json]').replace('  --name <name>  Name. Required.\n', ''))).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0060-10000000_TC-REQUIRED-MARKERS
  it('WI-0060-10000000_TC-REQUIRED-MARKERS marks exactly the options a command cannot run without as required', async () => {
    const rows = characterizationRows();
    const problems: string[] = [];
    for (const path of paths) {
      const help = metadataOf(path);
      if (help?.kind !== 'command') {
        problems.push(`${path}: no command metadata`);
        continue;
      }
      const required = help.options.filter((option) => option.required || option.demandOption).map((option) => option.name);
      for (const option of help.options) {
        if (option.required || option.demandOption || option.requiredWhen) {
          const conditional = !(option.required || option.demandOption);
          const omission = rows.find((row) => row.path === path && row.kind === 'missing' && row.omits === option.name && (row.conditional === true) === conditional);
          if (!omission) {
            problems.push(`${path}: no omission row for --${option.name}`);
            continue;
          }
          const result = await runRow(omission, { cli: cli! });
          if (result.run.code === 0) problems.push(`${omission.id}: exit 0 without --${option.name}`);
          if (JSON.stringify(result.after) !== JSON.stringify(result.before)) problems.push(`${omission.id}: changed the repository`);
          if (conditional) {
            const outside = rows.find((row) => row.path === path && row.kind === 'success' && !row.args.includes(`--${option.name}`));
            if (!outside) problems.push(`${path}: no success row outside the condition of --${option.name}`);
            else if ((await runRow(outside, { cli: cli! })).run.code !== 0) problems.push(`${outside.id}: does not succeed without --${option.name}`);
          }
        }
      }
      for (const row of rows.filter((candidate) => candidate.path === path && candidate.kind === 'success')) {
        for (const name of required) if (!row.args.includes(`--${name}`)) problems.push(`${row.id}: succeeds without required --${name}`);
      }
    }
    expect(problems).toEqual([]);
  }, LONG);

  // SDLC-TEST-CASE: WI-0060-10000000_TC-COMMAND-LISTINGS
  it('WI-0060-10000000_TC-COMMAND-LISTINGS lists exactly the dispatchable command paths in root and group help', async () => {
    const problems: string[] = [];
    const topLevel = [...new Set([...groups, ...paths].map((path) => path.split(' ')[0]!))].sort();
    expect(topLevel).toEqual(['bind', 'bootstrap', 'bundle', 'completion', 'config', 'doctor', 'guidelines', 'hook', 'launch', 'migrate', 'question', 'ref', 'release', 'repository', 'skill', 'stat', 'task', 'unbind', 'uninstall', 'use', 'version', 'work-item']);
    const root = await helpText('root');
    for (const finding of listingFindings('root', listedPaths(root), topLevel)) problems.push(`${finding.rule} ${finding.detail}`);
    // runCli swaps the working directory, environment, and console, so help texts are read one at a time.
    const groupHelp: string[] = [];
    for (const group of groups) {
      const expected = [...paths, ...groups].filter((path) => path.startsWith(`${group} `)).sort();
      const text = await helpText(group);
      groupHelp.push(text);
      for (const finding of listingFindings(group, listedPaths(text), expected)) problems.push(`${group}: ${finding.rule} ${finding.detail}`);
    }
    const listed = new Set([...listedPaths(root), ...groupHelp.flatMap(listedPaths)]);
    const rows = characterizationRows();
    for (const path of listed) {
      const run = await runCli(cli!, [...path.split(' '), '--help']);
      if (run.code !== 0 || !(run.stdout[0] ?? '').startsWith(`Usage: sdlc ${path} `)) problems.push(`${path} --help: ${run.code} ${run.stdout[0]}`);
      if (groups.includes(path)) continue;
      const success = rows.find((row) => row.path === path && row.kind === (INSTALLED_BUNDLE_ONLY.has(path) ? 'invalid' : 'success') && CAPTURED_ROWS[row.id] !== undefined);
      if (!success) {
        problems.push(`${path}: no success row`);
        continue;
      }
      const expected = CAPTURED_ROWS[success.id]!;
      const result = await runRow(success, { cli: cli! });
      if (!hasCapturedOutput(expected) || JSON.stringify(result.captured) !== JSON.stringify(expected)) problems.push(`${success.id}: output differs from the captured literal`);
      if (result.run.stdout.some((entry) => entry.startsWith('Usage: sdlc '))) problems.push(`${success.id}: printed help`);
    }
    expect(problems).toEqual([]);
    expect(listingFindings('synthetic', ['alpha one', 'alpha extra'], ['alpha one', 'alpha two']).map((finding) => `${finding.rule} ${finding.detail}`))
      .toEqual(['listing-missing alpha two', 'listing-extra alpha extra']);
  }, LONG);

  // SDLC-TEST-CASE: WI-0060-10000000_TC-EXAMPLES-VALID
  it('WI-0060-10000000_TC-EXAMPLES-VALID uses only valid invocations as examples', async () => {
    const problems: string[] = [];
    for (const path of paths) {
      const help = metadataOf(path);
      if (help?.kind !== 'command') {
        problems.push(`${path}: no command metadata`);
        continue;
      }
      const rendered = examplesOf(await helpText(path));
      expect(rendered, path).toEqual([...help.examples]);
      for (const finding of exampleFindings(path, help, rendered)) problems.push(`${finding.rule} ${finding.detail}`);
    }
    expect(problems).toEqual([]);
    const synthetic: CommandHelp = {
      kind: 'command', path: 'alpha run', summary: 'Run alpha.', exitStatuses: [{ code: 0, description: 'Done.' }],
      options: [{ name: 'name', type: 'string', description: 'Name.', required: true }, { name: 'json', type: 'boolean', description: 'JSON.' }],
      examples: [],
    };
    expect(exampleFindings('alpha run', synthetic, ['sdlc alpha walk --name n', 'sdlc alpha run --name n --bogus', 'sdlc alpha run --json']).map((finding) => finding.rule))
      .toEqual(['example-path', 'example-undocumented-option', 'example-missing-required']);
  }, LONG);

  // SDLC-TEST-CASE: WI-0060-10000000_TC-EXIT-STATUS-DOCUMENTED
  it('WI-0060-10000000_TC-EXIT-STATUS-DOCUMENTED documents exactly the exit statuses each command produces', async () => {
    const rows = [...characterizationRows(), ...helpTriggerRows(moduleNames)].filter((row) => row.kind !== 'help' && row.kind !== 'version');
    const problems: string[] = [];
    for (const path of paths) {
      const observed = [...new Set([...rows.filter((row) => row.module === path && CAPTURED_ROWS[row.id]).map((row) => CAPTURED_ROWS[row.id]!.code), ...(INSTALLED_BUNDLE_ONLY.has(path) ? [0] : [])])].sort();
      const documented = [...new Set(documentedExitCodes(await helpText(path)))].sort();
      for (const code of observed) if (!documented.includes(code)) problems.push(`${path}: exit ${code} is observed but not documented`);
      for (const code of documented) if (!observed.includes(code)) problems.push(`${path}: exit ${code} is documented but not observed`);
    }
    expect(problems).toEqual([]);
  }, LONG);
});

describe('WI-0060 help layout', () => {
  // SDLC-TEST-CASE: WI-0060-10000000_TC-LAYOUT-SECTIONS
  it('WI-0060-10000000_TC-LAYOUT-SECTIONS renders every help text in the standard section order', async () => {
    const problems: string[] = [];
    for (const target of helpTargets()) {
      const text = await helpText(target);
      const lines = text.split('\n');
      const usage = usageBlockOf(text) ?? '';
      const usageLines = usage.split('\n').length;
      const group = target === 'root' || groups.includes(target);
      const prefix = target === 'root' ? 'Usage: sdlc ' : `Usage: sdlc ${target}`;
      if (!lines[0]!.startsWith(prefix) || (target !== 'root' && ![undefined, ' '].includes(lines[0]![prefix.length]))) problems.push(`${target}: first line ${lines[0]}`);
      if (lines[usageLines] !== '' || (lines[usageLines + 1] ?? '').length === 0) problems.push(`${target}: no blank line and summary after the usage block`);
      for (const finding of sectionOrderFindings(target, text, group ? 'group' : 'command')) problems.push(`${finding.path}: ${finding.rule} ${finding.detail}`);
      const headings = lines.filter((line) => /^[A-Z][A-Za-z ]+:$/u.test(line));
      if (group) {
        const expectedHeadings = target === 'root' ? 'Work:|Setup:|Inspect:|Internal:|Other:|Options:' : 'Commands:|Options:';
        if (headings.join('|') !== expectedHeadings) problems.push(`${target}: headings ${headings.join('|')}`);
        if (!lines.at(-1)!.includes('sdlc <command> --help')) problems.push(`${target}: closing line ${lines.at(-1)}`);
      } else {
        // A command path that prefixes other paths (`work-item new`, parent of `work-item new edit`) lists them first.
        const commands = paths.some((path) => path.startsWith(`${target} `)) ? 'Commands:|' : '';
        if (headings.join('|') !== `${commands}Options:|Examples:|Exit status:`) problems.push(`${target}: headings ${headings.join('|')}`);
      }
    }
    expect(problems).toEqual([]);

    const misordered = ['Usage: sdlc alpha run', '', 'Run alpha.', '', 'Examples:', '  sdlc alpha run', '', 'Options:', '  -h, --help  Show this help.', '', 'Exit status:', '  0  Done.'].join('\n');
    expect(sectionOrderFindings('alpha run', misordered, 'command').map((finding) => finding.rule)).toEqual(['section-order']);

    const { createHelpCatalog } = await import('../src/cli/help.js') as typeof import('../src/cli/help.js');
    const synthetic = (help: CommandHelp): SdlcCommandModule => ({ command: help.path, describe: help.summary, help, builder: (argv) => argv, handler: () => 0 });
    const parent: CommandHelp = {
      kind: 'command', path: 'alpha run', summary: 'Run alpha.', options: [{ name: 'json', type: 'boolean', default: false, description: 'JSON.' }],
      examples: ['sdlc alpha run'], exitStatuses: [{ code: 0, description: 'Done.' }],
    };
    const child: CommandHelp = { ...parent, path: 'alpha run fast', summary: 'Run alpha fast.', examples: ['sdlc alpha run fast'] };
    const long: CommandHelp = {
      ...parent,
      path: 'alpha long',
      summary: 'Run alpha with many options.',
      options: Array.from({ length: 12 }, (_, index) => ({ name: `option-number-${index}`, type: 'string' as const, placeholder: `value-${index}`, description: `Option ${index}.` })),
      examples: ['sdlc alpha long'],
    };
    const catalog = createHelpCatalog([synthetic(parent), synthetic(child), synthetic(long)]);
    const prefix = catalog.render('alpha run').split('\n');
    const summaryIndex = prefix.indexOf('Run alpha.');
    expect(summaryIndex).toBeGreaterThan(0);
    expect(prefix.indexOf('Commands:')).toBeGreaterThan(summaryIndex);
    expect(prefix.indexOf('Commands:')).toBeLessThan(prefix.indexOf('Options:'));
    expect(listedPaths(prefix.join('\n'))).toEqual(['alpha run fast']);
    const wrapped = usageBlockOf(catalog.render('alpha long'))!.split('\n');
    expect(wrapped.length).toBeGreaterThan(1);
    expect(wrapped[0]!.startsWith('Usage: sdlc alpha long ')).toBe(true);
    for (const line of wrapped.slice(1)) expect(line).toMatch(/^ {2,}\[--option-number-\d+ <value-\d+>\]/u);
    for (const line of wrapped) expect(line.length).toBeLessThanOrEqual(120);
    expect(wrapped.join(' ').replace(/\s+/gu, ' ')).toBe(`Usage: sdlc alpha long ${long.options.map((option) => `[--${option.name} <${option.placeholder}>]`).join(' ')}`);
  }, LONG);

  // SDLC-TEST-CASE: WI-0060-10000000_TC-WIDTH-INDEPENDENT
  it('WI-0060-10000000_TC-WIDTH-INDEPENDENT produces identical, plain help at any terminal width', async () => {
    const problems: string[] = [];
    const original = Object.getOwnPropertyDescriptor(process.stdout, 'columns');
    try {
      for (const target of helpTargets()) {
        const renderings = new Set<string>();
        for (const columns of [undefined, 40, 300]) {
          if (columns === undefined) delete (process.stdout as { columns?: number }).columns;
          else Object.defineProperty(process.stdout, 'columns', { value: columns, configurable: true, writable: true });
          for (const environment of [undefined, '40', '300']) renderings.add(await helpText(target, cli!, { COLUMNS: environment }));
        }
        if (renderings.size !== 1) problems.push(`${target}: ${renderings.size} distinct renderings`);
        for (const text of renderings) for (const finding of plainTextFindings(target, text)) problems.push(`${finding.path}: ${finding.rule} ${finding.detail ?? ''}`);
      }
    } finally {
      if (original) Object.defineProperty(process.stdout, 'columns', original);
      else delete (process.stdout as { columns?: number }).columns;
    }
    expect(problems).toEqual([]);
  }, LONG);

  // SDLC-TEST-CASE: WI-0060-10000000_TC-HELP-WITHOUT-REPOSITORY
  it('WI-0060-10000000_TC-HELP-WITHOUT-REPOSITORY prints help outside a repository with no side effects', async () => {
    const parent = await realpath(await mkdtemp(join(tmpdir(), 'sdlc-wi0060-nogit-')));
    try {
      const fixture: CliFixture = { parent, root: join(parent, 'cwd'), home: join(parent, 'home') };
      await mkdir(fixture.root, { recursive: true });
      await mkdir(fixture.home, { recursive: true });
      await writeFile(join(fixture.home, '.gitconfig'), '');
      const environment = { GIT_CEILING_DIRECTORIES: parent };
      await expect(execFileAsync('git', ['rev-parse', '--show-toplevel'], {
        cwd: fixture.root,
        env: { ...process.env, HOME: fixture.home, XDG_CONFIG_HOME: fixture.home, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(fixture.home, '.gitconfig'), GIT_CEILING_DIRECTORIES: parent },
      })).rejects.toThrow();
      const before = await directoryState(parent);
      const problems: string[] = [];
      for (const target of helpTargets()) {
        const run = await runCli(fixture, helpArguments(target), environment);
        if (run.code !== 0 || run.stdout.length === 0 || run.stderr.length !== 0) problems.push(`${target}: ${JSON.stringify(run).slice(0, 200)}`);
      }
      expect(problems).toEqual([]);
      expect(await directoryState(parent)).toEqual(before);
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  }, LONG);
});

describe('WI-0060 help surfaces', () => {
  // SDLC-TEST-CASE: WI-0060-10000000_TC-HELP-TRIGGER-GOLDEN
  it('WI-0060-10000000_TC-HELP-TRIGGER-GOLDEN prints the approved help text for every help row', async () => {
    const rows = [...helpTriggerRows(moduleNames), ...helpTokenRows(moduleNames)].filter((row) => row.kind === 'help');
    expect(rows.some((row) => row.args.join(' ') === '--help task')).toBe(true);
    const problems: string[] = [];
    for (const row of rows) {
      const fixture = row.fixture === 'fresh' ? await copyCliRepository(cli!) : cli!;
      try {
        const repositoryBefore = await repositorySnapshot(fixture);
        const homeBefore = await directoryState(fixture.home);
        const run = await runCli(fixture, row.args);
        const expected = await golden(row.helpTarget!);
        if (run.code !== 0 || run.stderr.length !== 0) problems.push(`${row.id}: exit ${run.code}, stderr ${run.stderr.length}`);
        if (expected === undefined || `${run.stdout.join('\n')}\n` !== expected) problems.push(`${row.id}: stdout differs from ${goldenFileName(row.helpTarget!)}`);
        if (JSON.stringify(await repositorySnapshot(fixture)) !== JSON.stringify(repositoryBefore)) problems.push(`${row.id}: changed the repository`);
        if (JSON.stringify(await directoryState(fixture.home)) !== JSON.stringify(homeBefore)) problems.push(`${row.id}: changed HOME`);
      } finally {
        if (fixture !== cli) await removeCliFixture(fixture);
      }
    }
    expect(problems).toEqual([]);
  }, LONG);

  // SDLC-TEST-CASE: WI-0060-10000000_TC-BARE-GROUPS
  it('WI-0060-10000000_TC-BARE-GROUPS prints help for bare informational groups and keeps bare hook groups as usage errors', async () => {
    for (const group of INFORMATIONAL_GROUPS) {
      const run = await runCli(cli!, group.split(' '));
      expect([group, run.code, run.stderr]).toEqual([group, 0, []]);
      expect(`${run.stdout.join('\n')}\n`, group).toBe(await golden(group));
    }
    const staged = await createStagedMarkerRepository(cli!);
    try {
      for (const group of FACADE_GROUPS) {
        const index = await repositorySnapshot(staged);
        const run = await runCli(staged, group.split(' '));
        const help = await runCli(staged, [...group.split(' '), '--help']);
        expect([group, run.code, run.stdout]).toEqual([group, 2, []]);
        expect(run.stderr, group).toEqual([help.stdout.join('\n')]);
        expect(run.stderr.join('\n')).not.toMatch(/Finding|added |TEST_CASE/u);
        expect(await repositorySnapshot(staged)).toEqual(index);
      }
    } finally {
      await removeCliFixture(staged);
    }
  }, LONG);
});

describe('WI-0060 golden help and coverage', () => {
  // SDLC-TEST-CASE: WI-0060-10000000_TC-GOLDEN-HELP
  it('WI-0060-10000000_TC-GOLDEN-HELP matches the approved golden help for every path', async () => {
    const problems: string[] = [];
    for (const target of helpTargets()) {
      const expected = await golden(target);
      if (expected === undefined) problems.push(`${target}: no golden file ${goldenFileName(target)}`);
      else if (`${await helpText(target)}\n` !== expected) problems.push(`${target}: differs from ${goldenFileName(target)}`);
    }
    expect(problems).toEqual([]);
  }, LONG);

  // SDLC-TEST-CASE: WI-0060-10000000_TC-COVERAGE-GUARD
  it('WI-0060-10000000_TC-COVERAGE-GUARD covers every discovered path with a golden file and characterization rows', async () => {
    const rows = characterizationRows();
    const findings = coverageFindings({
      helpTargets: helpTargets(),
      goldenFiles: (await readdir(GOLDEN_DIRECTORY)).sort(),
      modules: moduleNames,
      rows: rows.map((row) => ({ module: row.module, path: row.path })),
    });
    expect(findings).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0060-10000000_TC-COVERAGE-GUARD-NEGATIVE
  it('WI-0060-10000000_TC-COVERAGE-GUARD-NEGATIVE reports paths without golden files or rows, and stale golden files or rows', () => {
    const valid = {
      helpTargets: ['root', 'alpha', 'alpha run'],
      goldenFiles: ['root.txt', 'alpha.txt', 'alpha-run.txt'],
      modules: ['alpha run'],
      rows: [{ module: 'alpha run', path: 'alpha run' }],
    };
    expect(coverageFindings(valid)).toEqual([]);
    const findings = coverageFindings({
      helpTargets: [...valid.helpTargets, 'alpha walk'],
      goldenFiles: [...valid.goldenFiles, 'alpha-gone.txt'],
      modules: [...valid.modules, 'alpha walk'],
      rows: [...valid.rows, { module: 'alpha run', path: 'alpha fly' }],
    });
    expect(findings.map((finding) => `${finding.rule}: ${finding.path}`)).toEqual([
      'missing-golden-file: alpha walk',
      'stale-golden-file: alpha-gone.txt',
      'module-without-rows: alpha walk',
      'row-for-undiscovered-path: alpha fly',
    ]);
  });
});

describe('WI-0139 work-item next help', () => {
  const SUMMARY = 'Select, among the non-complete work items whose dependsOn work items are all complete, the one with the highest priority, discovery order breaking ties.';

  // SDLC-TEST-CASE: WI-0139-10000000_TC-NEXT-HELP-PRIORITY-ORDER
  it('WI-0139-10000000_TC-NEXT-HELP-PRIORITY-ORDER states the highest-priority selection with discovery order breaking ties in the work-item next help and the work-item group listing', async () => {
    const next = await helpText('work-item next');
    const paragraphs = next.split(/\n\s*\n/);
    // Usage block, summary paragraph, description paragraph.
    expect(paragraphs[0]).toMatch(/^Usage: sdlc work-item next/);
    expect(paragraphs[1]!.split('\n').join(' ')).toBe(SUMMARY);
    expect(paragraphs[2]!.split('\n').join(' ')).toContain('in discovery order within one priority');
    for (const phrase of ['first non-complete', 'first discovered', 'work-item ID order']) expect(next).not.toContain(phrase);

    const group = (await helpText('work-item')).split('\n');
    const start = group.findIndex((line) => line.startsWith('  sdlc work-item next '));
    expect(start).toBeGreaterThanOrEqual(0);
    let entry = group[start]!.replace(/^  sdlc work-item next\s+/, '');
    for (let index = start + 1; index < group.length && /^ {10,}\S/.test(group[index]!); index += 1) entry += ` ${group[index]!.trim()}`;
    expect(entry).toBe(SUMMARY);
  });
});
