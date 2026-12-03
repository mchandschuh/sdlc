/**
 * Tests of WI-0283 about the orchestrator side of the configuration layers: the six layers and their order, the
 * committed .sdlc/config.json (machine-scope keys rejected, read from the primary branch), the per-user repository
 * file, the two files that are no layers any more, and session.json. They run `scripts/launch.mjs` (with a stub
 * `claude`), `sdlc config show`, the orchestrator state script and the dispatch classification against temporary
 * repositories (FIX-LAYERED-REPOSITORIES, tests/support/configuration-layers.ts); each test sets its own HOME and
 * SDLC_HOME, none reads the user's HOME or this repository's `.docs` data, and every child process has an explicit
 * time limit through the test's timeout.
 */
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveConfiguration } from '../../.claude/scripts/sdlc-configuration.mjs';
import {
  addWorktree, commitFile, commitRemoval, COMMITTED_FILE, CONFIG_V2, createLayerFixture, environmentLayer, git, LEGACY_FILE, printedDocument,
  put, removeLayerFixtures, runCli, runLaunch, runState, SDLC_CHECKOUT, SESSION_SCHEMA_PATH, schemaRegistryDirectory, showDocument, showProblems, userRepositoryDirectory,
  writeUserRepositoryFile, type LayerFixture,
} from '../support/configuration-layers.js';
import { preview } from '../support/claude-entry-dispatch.js';
import { validateAgainstSchema } from '../../src/core/work-item-validation.js';

const TIMEOUT = 120_000;

const savedEnvironment: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const key of ['SDLC_HOME', 'SDLC_CONFIG']) savedEnvironment[key] = process.env[key];
  delete process.env.SDLC_HOME;
  delete process.env.SDLC_CONFIG;
});

afterEach(async () => {
  for (const [key, value] of Object.entries(savedEnvironment)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await removeLayerFixtures();
});

/** The output line `configuration: {...}` of `launch.mjs --dry-run`. */
function dryRunConfiguration(stdout: string): Record<string, any> {
  const line = stdout.split('\n').find((candidate) => candidate.startsWith('configuration: '));
  if (line === undefined) throw new Error(`no configuration line in: ${stdout}`);
  return JSON.parse(line.slice('configuration: '.length)) as Record<string, any>;
}

function sessionPath(fixture: LayerFixture): string {
  return join(fixture.root, '.git', 'sdlc-orchestrator', 'session.json');
}

function storedPath(fixture: LayerFixture): string {
  return join(fixture.root, '.git', 'sdlc-orchestrator', 'config.json');
}

describe('WI-0283 configuration layers of the orchestrator', { timeout: TIMEOUT }, () => {
  // SDLC-TEST-CASE: WI-0283-10000000_TC-LAYER-PRECEDENCE
  it('WI-0283-10000000_TC-LAYER-PRECEDENCE merges the six layers in the requested order and reports the same values and origins from both commands', async () => {
    const fixture = await createLayerFixture();
    // Each layer overrides a key of the layer below it and keeps one key of its own; `caps` has members of three layers.
    await put(fixture.sdlcHome, 'config.json', {
      advisor: 'opus', gateConcurrency: 4, commitTrailer: 'user trailer', caps: { planner: 5, implementer: 5 }, gates: ['user gate one', 'user gate two'],
    });
    await writeUserRepositoryFile(fixture, fixture.sdlcHome, {
      gateConcurrency: 5, stabilityImproverEvery: 9, caps: { implementer: 6, reviewer: 3 }, gates: ['per-user gate'], stewardEvery: 7,
    });
    await commitFile(fixture, fixture.root, COMMITTED_FILE, { schema: CONFIG_V2, stewardEvery: 8, strategyRounds: 4, gates: ['committed gate one', 'committed gate two'], reviewRounds: 5 });
    const environmentDirectory = await environmentLayer(fixture, { schema: CONFIG_V2, reviewRounds: 6, commitTrailer: 'environment trailer', planner: { upgradeAfterFailedRounds: 4 } });
    const environment = { SDLC_HOME: fixture.sdlcHome, SDLC_CONFIG: environmentDirectory };

    const shown = await showDocument(fixture, { environment });
    const printed = await printedDocument(fixture, [], { environment });
    expect(await showProblems(shown)).toEqual([]);
    expect(await showProblems(printed)).toEqual([]);
    expect(printed.config, 'both commands report the same values').toEqual(shown.config);
    expect(printed.origins, 'and the same origins').toEqual(shown.origins);

    expect(shown.config).toMatchObject({
      advisor: 'opus',
      gateConcurrency: 5,
      commitTrailer: 'environment trailer',
      caps: { planner: 5, strategyReviewer: 1, implementer: 6, reviewer: 3, scopeRequestReviewer: 1, integratorPerTarget: 1 },
      planner: { model: 'sonnet', upgradeModel: 'opus', upgradeAfterFailedRounds: 4 },
      gates: ['committed gate one', 'committed gate two'],
      stewardEvery: 8,
      stabilityImproverEvery: 9,
      reviewRounds: 6,
      strategyRounds: 4,
    });
    expect(shown.origins).toMatchObject({
      '/advisor': 'user',
      '/gateConcurrency': 'user-repository',
      '/commitTrailer': 'environment',
      '/caps/planner': 'user',
      '/caps/strategyReviewer': 'defaults',
      '/caps/implementer': 'user-repository',
      '/caps/reviewer': 'user-repository',
      '/planner/model': 'defaults',
      '/planner/upgradeAfterFailedRounds': 'environment',
      '/gates': 'repository',
      '/stewardEvery': 'repository',
      '/stabilityImproverEvery': 'user-repository',
      '/reviewRounds': 'environment',
      '/strategyRounds': 'repository',
    });
    expect(shown.layers.map((layer) => [layer.layer, layer.present])).toEqual([
      ['defaults', true], ['user', true], ['user-repository', true], ['repository', true], ['environment', true],
    ]);
    expect(printed.layers.map((layer) => [layer.layer, layer.present]), 'launch.mjs adds the flags layer, absent without options').toEqual([
      ['defaults', true], ['user', true], ['user-repository', true], ['repository', true], ['environment', true], ['flags', false],
    ]);

    // A launch option wins over every layer, and arrays are replaced whole.
    const flagged = await printedDocument(fixture, ['--review-rounds', '7', '--planners', '8', '--gate', 'flag gate'], { environment });
    expect(await showProblems(flagged)).toEqual([]);
    expect(flagged.config).toMatchObject({ reviewRounds: 7, caps: { planner: 8, implementer: 6 }, gates: ['flag gate'] });
    expect(flagged.origins).toMatchObject({ '/reviewRounds': 'flags', '/caps/planner': 'flags', '/caps/implementer': 'user-repository', '/gates': 'flags', '/stewardEvery': 'repository' });
    expect(flagged.layers.find((layer) => layer.layer === 'flags')?.present).toBe(true);
  });

  // SDLC-TEST-CASE: WI-0283-10000000_TC-COMMITTED-MACHINE-KEY
  it('WI-0283-10000000_TC-COMMITTED-MACHINE-KEY rejects a machine-scope key in the committed file and accepts it in the per-user file', async () => {
    const fixture = await createLayerFixture();
    const registry = await schemaRegistryDirectory(fixture, 'registry');
    const environment = { SDLC_HOME: fixture.sdlcHome };
    const machineKeys = { commitTrailer: 'Committed trailer', caps: { implementer: 3 }, schemaRegistryRoot: registry } as const;

    const commands = async (): Promise<Array<{ readonly label: string; readonly code: number | null; readonly stdout: string; readonly stderr: string }>> => [
      { label: '--print-config', ...await runLaunch(fixture, ['--print-config'], { environment }) },
      { label: '--dry-run', ...await runLaunch(fixture, ['--dry-run'], { environment }) },
      { label: 'config show', ...await runCli(fixture, ['config', 'show'], { environment }) },
    ];

    for (const [key, value] of Object.entries(machineKeys)) {
      await commitFile(fixture, fixture.root, COMMITTED_FILE, { schema: CONFIG_V2, gates: ['yarn test'], [key]: value });
      for (const result of await commands()) {
        const output = `${result.stdout}${result.stderr}`;
        expect(result.code, `${result.label} with ${key} committed: ${output}`).not.toBe(0);
        expect(result.stderr, `${result.label} names the file`).toContain(COMMITTED_FILE);
        expect(result.stderr, `${result.label} names the key`).toContain(key);
        expect(result.stdout, `${result.label} prints no configuration`).not.toContain('"config"');
      }
    }

    await writeUserRepositoryFile(fixture, fixture.sdlcHome, machineKeys);
    await commitFile(fixture, fixture.root, COMMITTED_FILE, { schema: CONFIG_V2, gates: ['yarn test'], reviewRounds: 4 });
    for (const result of await commands()) expect([result.label, result.code, result.stderr.includes(COMMITTED_FILE)], `${result.label}: ${result.stderr}`).toEqual([result.label, 0, false]);
    const shown = await showDocument(fixture, { environment });
    expect(shown.config).toMatchObject({ commitTrailer: 'Committed trailer', caps: { implementer: 3 }, schemaRegistryRoot: registry, gates: ['yarn test'], reviewRounds: 4 });
    expect(shown.origins).toMatchObject({ '/commitTrailer': 'user-repository', '/schemaRegistryRoot': 'user-repository', '/gates': 'repository', '/reviewRounds': 'repository' });
  });

  // SDLC-TEST-CASE: WI-0283-10000000_TC-COMMITTED-SOURCE
  it('WI-0283-10000000_TC-COMMITTED-SOURCE reads the committed file from the primary branch, over the per-user file, in a linked worktree too', async () => {
    const fixture = await createLayerFixture();
    const environment = { SDLC_HOME: fixture.sdlcHome };
    await writeUserRepositoryFile(fixture, fixture.sdlcHome, { reviewRounds: 3 });
    await commitFile(fixture, fixture.root, COMMITTED_FILE, { schema: CONFIG_V2, reviewRounds: 5 });
    const worktree = await addWorktree(fixture, 'feature');

    const expectReviewRounds = async (expected: number, label: string): Promise<void> => {
      for (const [where, directory] of [['main checkout', fixture.root], ['linked worktree', worktree]] as const) {
        const shown = await showDocument(fixture, { cwd: directory, environment });
        expect([label, where, shown.config.reviewRounds, shown.origins!['/reviewRounds']]).toEqual([label, where, expected, 'repository']);
      }
      const printed = await printedDocument(fixture, [], { environment });
      expect([label, 'print-config', printed.config.reviewRounds, printed.origins!['/reviewRounds']]).toEqual([label, 'print-config', expected, 'repository']);
    };
    await expectReviewRounds(5, 'committed on master');

    // Only the working tree of the main checkout changes: the commit on master is read.
    await put(fixture.root, COMMITTED_FILE, { schema: CONFIG_V2, reviewRounds: 9 });
    await expectReviewRounds(5, 'edited in the main checkout, not committed');
    await git(fixture, fixture.root, ['checkout', '--quiet', '--', COMMITTED_FILE]);

    // Another value committed only on the worktree's branch: the branch is not read.
    await commitFile(fixture, worktree, COMMITTED_FILE, { schema: CONFIG_V2, reviewRounds: 8 });
    expect(await git(fixture, fixture.root, ['rev-parse', 'master'])).not.toBe(await git(fixture, worktree, ['rev-parse', 'HEAD']));
    await expectReviewRounds(5, 'committed on the worktree branch');

    // Committed on master it is read, and without the file the per-user file applies.
    await commitFile(fixture, fixture.root, COMMITTED_FILE, { schema: CONFIG_V2, reviewRounds: 6 });
    await expectReviewRounds(6, 'committed again on master');
    await commitRemoval(fixture, fixture.root, COMMITTED_FILE);
    const shown = await showDocument(fixture, { cwd: worktree, environment });
    expect([shown.config.reviewRounds, shown.origins!['/reviewRounds']]).toEqual([3, 'user-repository']);
  });

  // SDLC-TEST-CASE: WI-0283-10000000_TC-NPM-GATES
  it('WI-0283-10000000_TC-NPM-GATES launches a repository with npm gates set only in its per-user repository file', async () => {
    const fixture = await createLayerFixture();
    const gates = ['npm run typecheck', 'npm test'];
    const environment = { SDLC_HOME: fixture.sdlcHome };
    const file = await writeUserRepositoryFile(fixture, fixture.sdlcHome, { gates });
    expect(file).toMatch(/\/repositories\/repository-[0-9a-f]{8}\/config\.json$/u);

    const dryRun = await runLaunch(fixture, ['--dry-run'], { environment });
    expect(dryRun.code, `${dryRun.stdout}${dryRun.stderr}`).toBe(0);
    expect(dryRunConfiguration(dryRun.stdout).gates).toEqual(gates);
    expect(dryRun.stderr, 'npm gates match the package-lock.json').not.toContain('package-lock.json');

    const worktree = await addWorktree(fixture, 'feature');
    const shown = await showDocument(fixture, { cwd: worktree, environment });
    expect(shown.config.gates).toEqual(gates);
    expect(shown.origins!['/gates']).toBe('user-repository');

    const launched = await runLaunch(fixture, [], { environment });
    expect(launched.code, `${launched.stdout}${launched.stderr}`).toBe(0);
    expect((JSON.parse(await readFile(storedPath(fixture), 'utf8')) as { gates: string[] }).gates, 'the session records the gates').toEqual(gates);
    const stateGates = await runState(fixture, ['gates']);
    expect([stateGates.code, stateGates.stdout.trim().split('\n')]).toEqual([0, gates]);

    // Which file is read: the sdlc home is $SDLC_HOME, or ~/.sdlc when that is unset or empty, and the directory is <slug>-<id8>.
    const second = await createLayerFixture();
    const secondDirectory = await userRepositoryDirectory(second.homeSdlc, second.root);
    await put(secondDirectory, 'config.json', { gates });
    const gatesOf = async (extra: Record<string, string | undefined>): Promise<string[]> => dryRunConfiguration((await runLaunch(second, ['--dry-run'], { environment: extra })).stdout).gates;
    expect(await gatesOf({}), 'SDLC_HOME unset: <HOME>/.sdlc').toEqual(gates);
    expect(await gatesOf({ SDLC_HOME: '' }), 'SDLC_HOME empty: <HOME>/.sdlc').toEqual(gates);
    expect(await gatesOf({ SDLC_HOME: second.sdlcHome }), 'SDLC_HOME names another directory: the file under <HOME>/.sdlc is not read').toEqual([]);
    const identity = secondDirectory.split('/').at(-1)!;
    const [, slug, id8] = /^(.*)-([0-9a-f]{8})$/u.exec(identity)!;
    await put(join(second.sdlcHome, 'repositories', `${slug}-${id8.split('').reverse().join('')}`), 'config.json', { gates });
    expect(await gatesOf({ SDLC_HOME: second.sdlcHome }), 'a directory with another id8').toEqual([]);
    await put(join(second.sdlcHome, 'repositories', `other-${id8}`), 'config.json', { gates });
    expect(await gatesOf({ SDLC_HOME: second.sdlcHome }), 'a directory with another slug').toEqual([]);
    await put(join(second.sdlcHome, 'repositories', identity), 'config.json', { gates });
    expect(await gatesOf({ SDLC_HOME: second.sdlcHome }), 'the right directory under SDLC_HOME').toEqual(gates);
  });

  // SDLC-TEST-CASE: WI-0283-10000000_TC-LEGACY-FILES
  it('WI-0283-10000000_TC-LEGACY-FILES reads no .claude/sdlc-orchestrator.json and refuses a launch for a repository that holds one while no gates are set', async () => {
    const fixture = await createLayerFixture();
    const environment = { SDLC_HOME: fixture.sdlcHome };
    const legacy = { gates: ['legacy gate'], commitTrailer: 'Legacy trailer', reviewRounds: 9 };

    // The resolution function with an sdlc root that holds a legacy file reads only config/defaults.json.
    const sdlcRoot = join(fixture.parent, 'sdlc-root');
    const defaults = await readFile(join(SDLC_CHECKOUT, 'config', 'defaults.json'), 'utf8');
    await put(sdlcRoot, 'config/defaults.json', defaults);
    await put(sdlcRoot, LEGACY_FILE, legacy);
    const resolved = resolveConfiguration({
      sdlcRoot, repository: fixture.root, environment: { HOME: fixture.home }, homeDirectory: fixture.home, identity: () => ({ id: '0123456789abcdef0123456789abcdef', slug: 'repository' }),
    }) as { config: Record<string, unknown>; layers: Array<{ layer: string; location: string | null }>; problems: string[] };
    expect(resolved.problems).toEqual([]);
    expect(resolved.config).toEqual((({ schema: _schema, ...rest }) => rest)(JSON.parse(defaults) as Record<string, unknown>));
    expect(resolved.layers.map((layer) => layer.location ?? '').filter((location) => location.includes('sdlc-orchestrator.json'))).toEqual([]);

    // The old file committed on master: no command reads it, and a launch is refused while no gates are set.
    await commitFile(fixture, fixture.root, LEGACY_FILE, { gates: ['committed legacy gate'], commitTrailer: 'Committed legacy trailer', reviewRounds: 8 });
    const printed = await printedDocument(fixture, [], { environment });
    const shown = await showDocument(fixture, { environment });
    for (const document of [printed, shown]) {
      expect(document.config).toMatchObject({ gates: [], commitTrailer: '', reviewRounds: 3 });
      expect(JSON.stringify(document.layers)).not.toContain('sdlc-orchestrator.json');
    }
    const refused = await runLaunch(fixture, ['--dry-run'], { environment });
    expect(refused.code, `${refused.stdout}${refused.stderr}`).toBe(1);
    expect(refused.stderr).toContain(LEGACY_FILE);
    expect(refused.stderr).toContain(COMMITTED_FILE);
    expect(refused.stderr).toContain(join(fixture.sdlcHome, 'repositories'));
    expect(refused.stdout).toBe('');

    // Gates in the per-user repository file: the old file may stay, and the launch is not refused.
    await writeUserRepositoryFile(fixture, fixture.sdlcHome, { gates: ['npm test'] });
    const accepted = await runLaunch(fixture, ['--dry-run'], { environment });
    expect(accepted.code, `${accepted.stdout}${accepted.stderr}`).toBe(0);
    expect(dryRunConfiguration(accepted.stdout).gates).toEqual(['npm test']);

    // Without both files, nothing refuses the launch.
    await rm(join(fixture.sdlcHome, 'repositories'), { recursive: true, force: true });
    await commitRemoval(fixture, fixture.root, LEGACY_FILE);
    const clean = await runLaunch(fixture, ['--dry-run'], { environment });
    expect(clean.code, `${clean.stdout}${clean.stderr}`).toBe(0);
  });

  // SDLC-TEST-CASE: WI-0283-10000000_TC-SESSION
  it('WI-0283-10000000_TC-SESSION records only the options in session.json, applies layer edits to the running session and keeps an older record', async () => {
    const fixture = await createLayerFixture();
    const environment = { SDLC_HOME: fixture.sdlcHome };
    process.env.SDLC_HOME = fixture.sdlcHome;
    const home = process.env.HOME;
    process.env.HOME = fixture.home;
    try {
      const launched = await runLaunch(fixture, ['--review-rounds', '2'], { environment });
      expect(launched.code, `${launched.stdout}${launched.stderr}`).toBe(0);
      const session = JSON.parse(await readFile(sessionPath(fixture), 'utf8')) as Record<string, any>;
      expect(await validateAgainstSchema(SESSION_SCHEMA_PATH, session, SDLC_CHECKOUT)).toEqual([]);
      expect(session.overrides.reviewRounds).toBe(2);
      const text = JSON.stringify(session);
      expect(text, 'no absolute path').not.toMatch(/"\//u);
      for (const path of [fixture.parent, fixture.home, fixture.sdlcHome, '.sdlc']) expect(text, path).not.toContain(path);
      expect(Object.keys(session).sort()).toEqual(['overrides', 'schema']);

      // An edit of a layer file reaches the running session; the launch option keeps its precedence.
      const { classifyRepository } = await preview() as unknown as { classifyRepository(root: string): { steward: { every: number }; attention: Array<{ kind: string; stage: string; reason: string }> } };
      const file = await writeUserRepositoryFile(fixture, fixture.sdlcHome, { reviewRounds: 5, stewardEvery: 7 });
      const edited = classifyRepository(fixture.root);
      expect(edited.steward.every).toBe(7);
      expect(edited.attention.filter((entry) => entry.kind === 'config-invalid')).toEqual([]);
      expect((await runState(fixture, ['config', '--key', 'reviewRounds'])).stdout.trim()).toBe('2');
      expect((await runState(fixture, ['config', '--key', 'stewardEvery'])).stdout.trim()).toBe('7');

      // An invalid layer does not replace the last valid configuration.
      const stored = await readFile(storedPath(fixture), 'utf8');
      await writeFile(file, '{ "stewardEvery": 9\n');
      for (const run of [1, 2]) {
        const report = classifyRepository(fixture.root);
        const entries = report.attention.filter((entry) => entry.kind === 'config-invalid');
        expect(entries, `classification ${run}`).toHaveLength(1);
        expect(entries[0]!.stage).toBe('needs-user');
        expect(entries[0]!.reason).toContain(file);
        expect(report.steward.every, `classification ${run}: the last valid value`).toBe(7);
      }
      expect(await readFile(storedPath(fixture), 'utf8')).toBe(stored);
      expect((await runState(fixture, ['config', '--key', 'stewardEvery'])).stdout.trim()).toBe('7');

      // A session recorded by the previous launcher (configFile, repositoryFile, overrides) keeps its stored configuration.
      const older = await createLayerFixture();
      const previous = { configFile: join(older.parent, 'sdlc-orchestrator.json'), repositoryFile: join(older.root, LEGACY_FILE), overrides: { reviewRounds: 2 } };
      const config = { caps: { planner: 2, strategyReviewer: 1, implementer: 2, reviewer: 1, scopeRequestReviewer: 1, integratorPerTarget: 1 }, stewardEvery: 4, reviewRounds: 2, strategyRounds: 3, gates: ['older gate'], commitTrailer: 'Older' };
      await put(older.root, '.git/sdlc-orchestrator/session.json', previous);
      await put(older.root, '.git/sdlc-orchestrator/config.json', config);
      const sessionBefore = await readFile(sessionPath(older), 'utf8');
      const storedBefore = await readFile(storedPath(older), 'utf8');
      await writeUserRepositoryFile(older, fixture.sdlcHome, { stewardEvery: 9, gates: ['new gate'] });
      await put(older.root, LEGACY_FILE, { stewardEvery: 6 });
      for (const run of [1, 2]) {
        const report = classifyRepository(older.root);
        expect(report.attention.filter((entry) => entry.kind === 'config-invalid'), `older session, classification ${run}`).toEqual([]);
        expect(report.steward.every, `older session, classification ${run}`).toBe(4);
      }
      expect(await readFile(storedPath(older), 'utf8'), 'the stored configuration is not rewritten').toBe(storedBefore);
      expect(await readFile(sessionPath(older), 'utf8'), 'the session record is not rewritten').toBe(sessionBefore);
    } finally {
      if (home === undefined) delete process.env.HOME;
      else process.env.HOME = home;
    }
  });
});
