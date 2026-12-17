import { execFile } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import { guardedRepositoryRoot } from '../support/live-work-items-guard.js';

// WI-0330: `yarn test` stays stable when several test runs share the host. vitest.config.ts gives every hook a
// 120 s timeout and caps the forked test workers, and the hooks of the install suites carry an explicit timeout.

const root = guardedRepositoryRoot;
const vitest = join(root, 'node_modules/vitest/vitest.mjs');
const MINIMUM_HOOK_TIMEOUT_MS = 120_000;
const HOOK_NAMES = new Set(['beforeAll', 'afterAll', 'beforeEach', 'afterEach']);

// The files REQ_002 names: the ten tests/install files that exist at planning, and the WI-0295 test, whose
// afterAll also runs cleanupWorlds. Files that other work items add to tests/install/ are not listed.
const HOOK_FILES = [
  'tests/install/WI-0287-bind.test.ts',
  'tests/install/WI-0287-commands.test.ts',
  'tests/install/WI-0287-terminal.test.ts',
  'tests/install/WI-0287.test.ts',
  'tests/install/WI-0288.test.ts',
  'tests/install/WI-0290-acceptance.test.ts',
  'tests/install/WI-0290.test.ts',
  'tests/install/WI-0298.test.ts',
  'tests/install/WI-0299-init.test.ts',
  'tests/install/WI-0299.test.ts',
  'tests/sdlc-development/WI-0295.test.ts',
];

interface LoadedConfig {
  readonly test?: {
    readonly hookTimeout?: unknown;
    readonly pool?: unknown;
    readonly poolOptions?: { readonly forks?: { readonly minForks?: unknown; readonly maxForks?: unknown } };
  };
}

async function loadRepositoryConfig(): Promise<LoadedConfig> {
  const loaded = (await import(pathToFileURL(join(root, 'vitest.config.ts')).href)) as { default: LoadedConfig };
  return loaded.default;
}

/** The numeric value of a literal such as `120_000`, or undefined for any other expression. */
function literalValue(node: ts.Node | undefined): number | undefined {
  return node !== undefined && ts.isNumericLiteral(node) ? Number(node.text) : undefined;
}

/** The hook calls of `source` that have no timeout argument of at least the minimum, as `<hook> (line <n>)`, and how many hook calls it has. */
function checkHookCalls(fileName: string, source: string): { readonly problems: string[]; readonly hookCalls: number } {
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const constants = new Map<string, number>();
  const visitDeclarations = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && (ts.getCombinedNodeFlags(node) & ts.NodeFlags.Const) !== 0) {
      const value = literalValue(node.initializer);
      if (value !== undefined) constants.set(node.name.text, value);
    }
    ts.forEachChild(node, visitDeclarations);
  };
  visitDeclarations(file);
  const problems: string[] = [];
  let hookCalls = 0;
  const visitCalls = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && HOOK_NAMES.has(node.expression.text)) {
      hookCalls += 1;
      const argument = node.arguments[1];
      const value = argument !== undefined && ts.isIdentifier(argument) ? constants.get(argument.text) : literalValue(argument);
      if (value === undefined || value < MINIMUM_HOOK_TIMEOUT_MS) {
        const line = file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
        problems.push(`${node.expression.text} (line ${line})`);
      }
    }
    ts.forEachChild(node, visitCalls);
  };
  visitCalls(file);
  return { problems, hookCalls };
}

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
}, MINIMUM_HOOK_TIMEOUT_MS);

describe('WI-0330 stable full test runs', () => {
  // SDLC-TEST-CASE: WI-0330-10000000_TC-HOOK-TIMEOUT
  it('WI-0330-10000000_TC-HOOK-TIMEOUT sets the hook timeout of the repository configuration to 120 s', async () => {
    const config = await loadRepositoryConfig();
    expect(config.test?.hookTimeout).toBe(120_000);
  });

  // SDLC-TEST-CASE: WI-0330-10000000_TC-EXPLICIT-HOOK-TIMEOUTS
  it('WI-0330-10000000_TC-EXPLICIT-HOOK-TIMEOUTS gives every hook call of the install suites and the WI-0295 test a timeout of at least 120 s', async () => {
    // The check itself rejects a missing argument, a smaller literal and a name bound to nothing useful.
    const bad = "const small = 10_000; afterAll(cleanupWorlds); afterEach(cleanupWorlds, 119_999); beforeAll(async () => {}, small); beforeEach(async () => {}, unknown);";
    expect(checkHookCalls('bad.test.ts', bad)).toEqual({ hookCalls: 4, problems: ['afterAll (line 1)', 'afterEach (line 1)', 'beforeAll (line 1)', 'beforeEach (line 1)'] });
    const good = "const LIMIT = 300_000; beforeAll(async () => {}, LIMIT); afterAll(cleanupWorlds, 120_000);";
    expect(checkHookCalls('good.test.ts', good)).toEqual({ hookCalls: 2, problems: [] });

    for (const path of HOOK_FILES) {
      const result = checkHookCalls(path, await readFile(join(root, path), 'utf8'));
      expect(result.hookCalls, `${path} has a hook call`).toBeGreaterThan(0);
      expect(result.problems, `${path}: hook calls without a timeout of at least ${MINIMUM_HOOK_TIMEOUT_MS} ms`).toEqual([]);
    }
  });

  // SDLC-TEST-CASE: WI-0330-10000000_TC-WORKER-CAP
  it('WI-0330-10000000_TC-WORKER-CAP caps the forked test workers at a fixed small number with a lower bound', async () => {
    const config = await loadRepositoryConfig();
    const forks = config.test?.poolOptions?.forks;
    const { minForks, maxForks } = forks ?? {};
    expect(Number.isInteger(maxForks), 'maxForks is an integer').toBe(true);
    expect(maxForks as number, 'maxForks').toBeGreaterThanOrEqual(1);
    expect(maxForks as number, 'maxForks').toBeLessThanOrEqual(4);
    expect(Number.isInteger(minForks), 'minForks is an integer').toBe(true);
    expect(minForks as number, 'minForks').toBeGreaterThanOrEqual(1);
    expect(minForks as number, 'minForks').toBeLessThanOrEqual(maxForks as number);
    const pool = config.test?.pool;
    expect(pool === undefined || pool === 'forks', 'pool').toBe(true);
  });

  // SDLC-TEST-CASE: WI-0330-10000000_TC-CAP-STARTS
  it('WI-0330-10000000_TC-CAP-STARTS starts and passes a vitest run with the configured pool and timeout options', { timeout: MINIMUM_HOOK_TIMEOUT_MS }, async () => {
    const config = await loadRepositoryConfig();
    const runRoot = await realpath(await mkdtemp(join(tmpdir(), 'sdlc-vitest-cap-')));
    temporaryDirectories.push(runRoot);
    // The child configuration carries only the values read from the repository configuration, and globals, so
    // that the one test needs no import of vitest from outside the repository.
    const childConfig = { test: { globals: true, hookTimeout: config.test?.hookTimeout, poolOptions: config.test?.poolOptions } };
    await writeFile(join(runRoot, 'vitest.config.mjs'), `export default ${JSON.stringify(childConfig)};\n`);
    await writeFile(join(runRoot, 'one.test.mjs'), "test('one passes', () => {\n  expect(1 + 1).toBe(2);\n});\n");
    const args = [vitest, 'run', '--root', runRoot, '--config', join(runRoot, 'vitest.config.mjs'), '--reporter', 'json'];
    const result = await new Promise<{ code: number; stdout: string; stderr: string }>((resolvePromise) => {
      execFile(process.execPath, args, { cwd: runRoot, env: { ...process.env, NO_COLOR: '1' }, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
        resolvePromise({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout, stderr });
      });
    });
    expect(result.code, result.stderr + result.stdout).toBe(0);
    const report = JSON.parse(result.stdout.slice(result.stdout.indexOf('{'))) as { numPassedTests: number; numFailedTests: number; numTotalTests: number };
    expect(report).toMatchObject({ numPassedTests: 1, numFailedTests: 0, numTotalTests: 1 });
  });
});
