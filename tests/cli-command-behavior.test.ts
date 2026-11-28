/**
 * WI-0060 characterization suite: every command's non-help behavior, the help-trigger classification, version
 * output, and parser configuration, compared with literals captured from the implementation base. The row table
 * and the literals live in tests/support/cli-command-fixture.ts. This file passes on the implementation-base
 * source with the same bytes (TC-CHARACTERIZATION-AT-BASELINE).
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SdlcCommandModule } from '../src/cli/command-types.js';
import {
  CAPTURED_ROWS,
  PACKAGE_ROOT,
  PARSER_SNAPSHOT,
  characterizationRows,
  collectionPairs,
  createCliRepository,
  discoverCliModules,
  hasCapturedOutput,
  helpTokenRows,
  helpTriggerRows,
  parserConfiguration,
  removeCliFixture,
  runCli,
  runRow,
  versionRows,
  type CliFixture,
  type CliRow,
} from './support/cli-command-fixture.js';

const LONG = 600_000;
let cli: CliFixture | undefined;
let modules: readonly SdlcCommandModule[] = [];
let moduleNames: readonly string[] = [];

beforeAll(async () => {
  modules = await discoverCliModules();
  moduleNames = modules.map((module) => module.command);
  cli = await createCliRepository();
}, LONG);

afterAll(async () => {
  await removeCliFixture(cli);
});

async function packageVersion(): Promise<string> {
  return (JSON.parse(await readFile(join(PACKAGE_ROOT, 'package.json'), 'utf8')) as { version: string }).version;
}

/** Run each row and compare it with its captured literal; return the rows whose result differs. */
async function compareRows(rows: readonly CliRow[]): Promise<string[]> {
  const differences: string[] = [];
  for (const row of rows) {
    const expected = CAPTURED_ROWS[row.id];
    if (!expected) {
      differences.push(`${row.id}: no captured literal`);
      continue;
    }
    const result = await runRow(row, { cli: cli! });
    try {
      expect(result.captured, row.id).toEqual(expected);
    } catch (error) {
      differences.push(`${row.id}: ${error instanceof Error ? error.message.split('\n').slice(0, 12).join('\n') : String(error)}`);
      continue;
    }
    if (!row.mutating) {
      try {
        expect(result.after, `${row.id} changed the repository`).toEqual(result.before);
      } catch {
        differences.push(`${row.id}: changed the repository`);
      }
    }
    if (hasCapturedOutput(expected) && row.args.includes('--json') && expected.stdout.length > 0 && row.kind !== 'help') {
      const parsed = JSON.parse(result.run.stdout.join('\n')) as unknown;
      expect(parsed, row.id).toBeTypeOf('object');
    }
  }
  return differences;
}

describe('WI-0060 command characterization', () => {
  // SDLC-TEST-CASE: WI-0060-10000000_TC-COMMAND-CHARACTERIZATION
  it('WI-0060-10000000_TC-COMMAND-CHARACTERIZATION keeps every command exit status, output, and repository effect', async () => {
    const rows = characterizationRows();
    expect(new Set(rows.map((row) => row.id)).size).toBe(rows.length);

    // Every discovered module has rows, every pair of collection name and document type has a dispatch row, and
    // every captured literal belongs to a row of the table.
    for (const module of moduleNames) expect(rows.some((row) => row.module === module), `module without rows: ${module}`).toBe(true);
    for (const pair of collectionPairs()) {
      const covered = rows.some((row) => row.kind === 'dispatch' && row.collection?.name === pair.name && row.collection.documentType === pair.documentType);
      expect(covered, `no dispatch row for ${pair.group} ${pair.name} list / ${pair.documentType}`).toBe(true);
    }

    const ids = new Set([...rows, ...helpTriggerRows(moduleNames), ...helpTokenRows(moduleNames)].map((row) => row.id));
    expect(Object.keys(CAPTURED_ROWS).filter((id) => !ids.has(id))).toEqual([]);

    expect(await compareRows(rows)).toEqual([]);

    // Positive controls on the mutating success rows.
    const start = rows.find((row) => row.module === 'work-item start' && row.kind === 'success')!;
    expect((await runRow(start, { cli: cli! })).run.code).toBe(0);
    const startJson = rows.find((row) => row.module === 'work-item start' && row.kind === 'json')!;
    expect(JSON.parse((await runRow(startJson, { cli: cli! })).run.stdout.join('\n'))).toMatchObject({ started: true });
  }, LONG);

  // SDLC-TEST-CASE: WI-0060-10000000_TC-HELP-TRIGGER-MATRIX
  it('WI-0060-10000000_TC-HELP-TRIGGER-MATRIX keeps which invocations print help and their streams and exit statuses', async () => {
    const rows = helpTriggerRows(moduleNames);
    expect(new Set(rows.map((row) => row.id)).size).toBe(rows.length);
    expect(rows.filter((row) => row.kind === 'help').length).toBeGreaterThan(0);
    expect(rows.filter((row) => row.kind === 'control').length).toBeGreaterThan(0);
    expect(await compareRows(rows)).toEqual([]);
  }, LONG);

  // SDLC-TEST-CASE: WI-0060-10000000_TC-HELP-TOKEN-AFTER-PATH
  it('WI-0060-10000000_TC-HELP-TOKEN-AFTER-PATH keeps the help token after every command path printing help', async () => {
    const rows = helpTokenRows(moduleNames);
    expect(rows.length).toBeGreaterThan(0);
    expect(await compareRows(rows)).toEqual([]);
  }, LONG);

  // SDLC-TEST-CASE: WI-0060-10000000_TC-VERSION-UNCHANGED
  it('WI-0060-10000000_TC-VERSION-UNCHANGED prints the package version for every version form', async () => {
    const version = await packageVersion();
    const rows = versionRows(moduleNames);
    for (const route of [['stat'], ['task', 'list'], ['task', 'test-case', 'list'], ['work-item', 'requirement', 'list'], ['hook'], ['hook', 'precommit'], ['hook', 'precommit', 'testCase']]) {
      expect(rows.some((row) => row.args.join(' ') === [...route, '--version'].join(' ')), route.join(' ')).toBe(true);
    }
    const failures: string[] = [];
    for (const row of rows) {
      const run = await runCli(cli!, row.args);
      if (run.code !== 0 || run.stdout.length !== 1 || run.stdout[0] !== version || run.stderr.length !== 0) failures.push(`${row.args.join(' ')}: ${JSON.stringify(run)}`);
    }
    expect(failures).toEqual([]);
  }, LONG);

  // SDLC-TEST-CASE: WI-0060-10000000_TC-PARSER-CONFIG-UNCHANGED
  it('WI-0060-10000000_TC-PARSER-CONFIG-UNCHANGED keeps every command parser configuration', async () => {
    const version = await packageVersion();
    expect([...moduleNames].sort()).toEqual(Object.keys(PARSER_SNAPSHOT).sort());
    for (const module of modules) expect(parserConfiguration(module, version), module.command).toEqual(PARSER_SNAPSHOT[module.command]);
    expect(PARSER_SNAPSHOT['work-item new']?.demanded).toContain('title');
  });
});
