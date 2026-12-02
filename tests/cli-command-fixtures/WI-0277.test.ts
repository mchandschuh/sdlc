/**
 * Tests of WI-0277: the characterization rows, captured output literals and parser snapshot entries of the CLI
 * commands are contributed by one file per command to the registry of tests/support/cli-command-fixtures/, which
 * reads its contribution files from the directory, so a new command adds a file and edits no shared file.
 */
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { allRows, CAPTURED_ROWS, discoverCliModules, PARSER_SNAPSHOT, characterizationRows, PACKAGE_ROOT } from '../support/cli-command-fixture.js';
import { CONTRIBUTION_DIRECTORY, loadFixtureRegistry } from '../support/cli-command-fixtures/registry.js';

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

// The second test discovers every command module and builds every row, which a shared CPU stretches.
const FIXTURE_TEST_TIME_LIMIT_MS = 120_000;

const SHARED_FILE = join(PACKAGE_ROOT, 'tests', 'support', 'cli-command-fixture.ts');

const PARSER_ENTRY = (command: string) => ({
  command, keys: ['help', 'json', 'version'], aliases: { help: ['h'], version: ['v'] },
  types: { help: 'boolean', json: 'boolean', version: 'boolean' }, defaults: { json: false }, demanded: [], positionals: [],
});

/** The contribution file of a made-up command: one row, one captured literal and one parser entry. */
function contribution(command: string): string {
  const row = { kind: 'success', args: ['--json'], fixture: 'cli' };
  const id = `success : ${command}`;
  return `${JSON.stringify({
    rows: { [command]: [row] },
    parser: { [command]: PARSER_ENTRY(command) },
    captured: { [id]: { code: 0, stdout: [`${command} output`], stderr: [] } },
  }, null, 2)}\n`;
}

describe('CLI command fixtures of one file per command (WI-0277)', { timeout: FIXTURE_TEST_TIME_LIMIT_MS }, () => {
  // SDLC-TEST-CASE: WI-0277-10000000_TC-REGISTRY-CONTRIBUTION
  it('WI-0277-10000000_TC-REGISTRY-CONTRIBUTION assembles rows, literals and parser entries from the contribution files of a directory', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'sdlc-cli-fixture-registry-'));
    temporaryDirectories.push(directory);
    await writeFile(join(directory, 'made-up-one.json'), contribution('made-up one'));
    await writeFile(join(directory, 'made-up-two.json'), contribution('made-up two'));
    expect((await readdir(directory)).sort()).toEqual(['made-up-one.json', 'made-up-two.json']);

    const registry = loadFixtureRegistry(directory);
    const row = { kind: 'success', args: ['--json'], fixture: 'cli' };
    expect(registry.moduleRows).toEqual({ 'made-up one': [row], 'made-up two': [row] });
    expect(registry.parserSnapshot).toEqual({ 'made-up one': PARSER_ENTRY('made-up one'), 'made-up two': PARSER_ENTRY('made-up two') });
    expect(registry.capturedRows).toEqual({
      'success : made-up one': { code: 0, stdout: ['made-up one output'], stderr: [] },
      'success : made-up two': { code: 0, stdout: ['made-up two output'], stderr: [] },
    });
    expect(registry.sources.rows).toEqual({ 'made-up one': 'made-up-one.json', 'made-up two': 'made-up-two.json' });
  });

  // SDLC-TEST-CASE: WI-0277-10000000_TC-REGISTRY-NO-SHARED-LIST
  it('WI-0277-10000000_TC-REGISTRY-NO-SHARED-LIST takes every command\'s rows, literals and parser entry from a contribution file, none from tests/support/cli-command-fixture.ts', async () => {
    const registry = loadFixtureRegistry();
    const files = new Set((await readdir(CONTRIBUTION_DIRECTORY)).filter((name) => name.endsWith('.json')));
    const sharedText = await readFile(SHARED_FILE, 'utf8');
    const modules = (await discoverCliModules()).map((module) => module.command);
    expect(modules.length).toBeGreaterThan(0);
    const rows = allRows(modules);

    const rowFiles = new Map<string, string>();
    for (const module of modules) {
      const rowsFile = registry.sources.rows[module];
      const parserFile = registry.sources.parser[module];
      expect(files.has(rowsFile), `${module}: rows come from a contribution file`).toBe(true);
      expect(files.has(parserFile), `${module}: parser entry comes from a contribution file`).toBe(true);
      const capturedIds = rows.filter((row) => row.module === module && registry.capturedRows[row.id] !== undefined).map((row) => row.id);
      expect(capturedIds.length, `${module}: captured literals`).toBeGreaterThan(0);
      for (const id of capturedIds) expect(files.has(registry.sources.captured[id]), `${module}: ${id} comes from a contribution file`).toBe(true);
      rowFiles.set(module, rowsFile);
    }
    // A contribution file is the source of the rows of one command module only.
    expect(new Set(rowFiles.values()).size, 'files that contribute rows').toBe(rowFiles.size);
    // The assembled tables are the registry's, and nothing outside the directory contributes.
    expect(Object.values(registry.sources).flatMap((section) => Object.values(section)).every((file) => files.has(file))).toBe(true);
    expect(CAPTURED_ROWS).toEqual(registry.capturedRows);
    expect(PARSER_SNAPSHOT).toEqual(registry.parserSnapshot);
    expect(characterizationRows().length).toBe(Object.values(registry.moduleRows).reduce((count, specs) => count + specs.length, 0));
    for (const id of Object.keys(registry.capturedRows)) expect(sharedText.includes(id), `tests/support/cli-command-fixture.ts holds the captured row id ${id}`).toBe(false);
  });
});
