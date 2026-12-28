/**
 * Tests of WI-0327: the team policy key `testRunners`, and named-file test runs through `gate-run` taking the
 * `gateConcurrency` turns. Every test builds temporary repositories with a temporary HOME and sdlc home, so no test reads
 * this repository's own `.docs` data or orchestrator state or the user's configuration, and no test starts a real test
 * runner: the runner is a script of the fixture. The shared helpers come from tests/support/claude-entry-dispatch.ts and
 * tests/support/configuration-layers.ts.
 */
import { chmod, mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { validateConfig } from '../../.claude/scripts/sdlc-configuration.mjs';
import { childEnvironment, cleanupTemporaryDirectories, git, runNode, scripts, trackTemporaryDirectory, write } from '../support/claude-entry-dispatch.js';
import {
  COMMITTED_FILE, commitFile, CONFIG_V2, committedFileProblems, configProblems, createLayerFixture, removeLayerFixtures, runCli, SDLC_CHECKOUT,
} from '../support/configuration-layers.js';

const TIMEOUT = 120_000;
const STATE_SCRIPT = join(scripts, 'sdlc-orchestrator-state.mjs');
const ORCHESTRATOR = '.git/sdlc-orchestrator';

afterEach(async () => {
  await Promise.all([cleanupTemporaryDirectories(), removeLayerFixtures()]);
});

async function json(path: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(join(SDLC_CHECKOUT, path), 'utf8')) as Record<string, unknown>;
}

/** The problems validateConfig reports about `testRunners` for the shipped defaults with `testRunners` set to `value`. */
async function ruleProblems(value: unknown): Promise<string[]> {
  return validateConfig({ ...await json('config/defaults.json'), schema: undefined, testRunners: value } as Record<string, unknown>)
    .filter((problem: string) => problem.includes('testRunners'));
}

describe('the testRunners setting of the orchestrator configuration (WI-0327)', { timeout: TIMEOUT }, () => {
  // SDLC-TEST-CASE: WI-0327-10000000_TC-CONFIG-KEY
  it('WI-0327-10000000_TC-CONFIG-KEY is a team policy key, an array of non-empty strings, empty by default and vitest in the sdlc repository', async () => {
    const runners = ['vitest', 'pytest'];
    expect(await configProblems({ schema: CONFIG_V2, testRunners: runners }), 'the schema accepts an array').toEqual([]);
    expect(await committedFileProblems({ schema: CONFIG_V2, testRunners: runners }), 'the committed-file definition accepts an array').toEqual([]);
    expect(await ruleProblems(runners), 'the rules accept an array').toEqual([]);
    for (const value of ['vitest', ['']]) {
      const label = JSON.stringify(value);
      expect((await configProblems({ schema: CONFIG_V2, testRunners: value })).length, `the schema rejects ${label}`).toBeGreaterThan(0);
      expect((await committedFileProblems({ schema: CONFIG_V2, testRunners: value })).length, `the committed-file definition rejects ${label}`).toBeGreaterThan(0);
      expect((await ruleProblems(value)).length, `the rules reject ${label}`).toBeGreaterThan(0);
    }

    expect((await json('config/defaults.json')).testRunners, 'the default').toEqual([]);
    expect((await json(COMMITTED_FILE)).testRunners, 'the sdlc repository').toEqual(['vitest']);

    const fixture = await createLayerFixture();
    await commitFile(fixture, fixture.root, COMMITTED_FILE, { schema: CONFIG_V2, testRunners: ['pytest'] });
    const shown = await runCli(fixture, ['config', 'show', '--origin'], { environment: { SDLC_HOME: fixture.sdlcHome } });
    expect(shown.code, shown.stderr).toBe(0);
    expect(shown.stdout.split('\n')).toContain('/testRunners = ["pytest"]  (repository)');
  });
});

/**
 * The fake test runner: `vitest run <file>`. It appends `start <file>` and, a while later, `end <file>` to the log beside
 * it, prints a line that names the file and exits with 3 for tests/b.test.ts, otherwise 0.
 */
const RUNNER = `#!/usr/bin/env node
const { appendFileSync } = require('node:fs');
const { join } = require('node:path');
const file = process.argv[3];
const log = (event) => appendFileSync(join(__dirname, 'runs.log'), event + ' ' + file + '\\n');
log('start');
setTimeout(() => {
  log('end');
  console.log('ran ' + file);
  process.exitCode = file.endsWith('b.test.ts') ? 3 : 0;
}, 1500);
`;

describe('named-file runs through gate-run (WI-0327)', { timeout: TIMEOUT }, () => {
  // SDLC-TEST-CASE: WI-0327-10000000_TC-GATE-RUN-NAMED-FILES
  it('WI-0327-10000000_TC-GATE-RUN-NAMED-FILES take the gateConcurrency turns, one after the other at a limit of 1', async () => {
    const base = trackTemporaryDirectory(await realpath(await mkdtemp(join(tmpdir(), 'sdlc-wi0327-'))));
    const main = join(base, 'main');
    for (const directory of [main, join(base, 'home'), join(base, 'sdlc-home'), join(base, 'runner')]) await mkdir(directory);
    await git(main, ['init', '--quiet', '--initial-branch=master']);
    await write(main, 'README.md', 'gate-run fixture\n');
    await git(main, ['add', '-A']);
    await git(main, ['commit', '--quiet', '--no-verify', '-m', 'fixture']);
    const worktrees = [join(base, 'first'), join(base, 'second')];
    for (const [index, worktree] of worktrees.entries()) await git(main, ['worktree', 'add', '--quiet', '-b', `WI-000${index + 1}-feature`, worktree]);
    await write(main, `${ORCHESTRATOR}/config.json`, `${JSON.stringify({ gateConcurrency: 1 })}\n`);
    const runner = join(base, 'runner', 'vitest');
    await writeFile(runner, RUNNER);
    await chmod(runner, 0o755);
    const environment = childEnvironment(join(base, 'home'), join(base, 'sdlc-home'));
    const commands = [`${runner} run tests/a.test.ts`, `${runner} run tests/b.test.ts`];

    const results = await Promise.all(commands.map((command, index) => runNode(
      [STATE_SCRIPT, 'gate-run', '--work-item', `WI-000${index + 1}`, '--agent', 'sdlc-implementer', '--command', command],
      worktrees[index],
      environment,
    )));

    expect(results.map((result) => result.status), results.map((result) => result.stderr).join('')).toEqual([0, 3]);
    expect(results.map((result) => result.stdout), 'each passes its output through').toEqual(['ran tests/a.test.ts\n', 'ran tests/b.test.ts\n']);
    const log = (await readFile(join(base, 'runner', 'runs.log'), 'utf8')).split('\n').filter(Boolean);
    expect(log.map((line) => line.split(' ')[0]), 'the second run starts after the first has ended').toEqual(['start', 'end', 'start', 'end']);
    const events = (await readFile(join(main, ORCHESTRATOR, 'events.jsonl'), 'utf8')).split('\n').filter(Boolean)
      .map((line) => JSON.parse(line) as { type: string; command?: string });
    for (const type of ['gate-start', 'gate-end']) {
      expect(events.filter((event) => event.type === type).map((event) => event.command).sort(), type).toEqual(commands);
    }
  });
});
