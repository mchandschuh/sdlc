/**
 * Tests of WI-0283 about the configuration layers as the CLI and launch.mjs expose them: the closed schema
 * sdlc-config/v2, the neutral defaults, the CLI commands reading their keys through the layers, this repository's own
 * committed policy file and `sdlc config show`. The tests of the orchestrator side (precedence of the six layers, the
 * committed file, the per-user file, the old files and session.json) are in tests/claude-entry-dispatch/WI-0283.test.ts.
 * Every test builds temporary repositories with a temporary HOME and sdlc home (FIX-LAYERED-REPOSITORIES, from
 * tests/support/configuration-layers.ts); none reads the user's HOME or this repository's `.docs` data, uses the
 * network or runs a real `claude`.
 */
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ALL_KEYS, CAPS_KEYS, LAYER_NAMES, ORCHESTRATOR_KEYS, PLANNER_KEYS, POLICY_KEYS, URGENT_CAPS_KEYS } from '../.claude/scripts/sdlc-configuration.mjs';
import {
  commitFile, committedFileProblems, configProblems, CONFIG_V1, CONFIG_V2, COMMITTED_FILE, createLayerFixture, directoryState, environmentLayer, git,
  LEGACY_FILE, printedDocument, put, removeLayerFixtures, runCli, SDLC_CHECKOUT, schemaRegistryDirectory, showDocument, showProblems, writeUserRepositoryFile,
  type LayerFixture,
} from './support/configuration-layers.js';
import { copyStoredWorkItemFixture } from './support/work-item-fixture-repository.js';

const TIMEOUT = 120_000;

afterEach(removeLayerFixtures);

/** Every orchestrator key set, as a layer file would. */
const EVERYTHING = {
  caps: { planner: 3, strategyReviewer: 2, implementer: 4, reviewer: 2, scopeRequestReviewer: 2, integratorPerTarget: 1 },
  urgentCaps: { planner: 4, strategyReviewer: 4, implementer: 4, reviewer: 4, scopeRequestReviewer: 4 },
  planner: { model: 'opus', upgradeModel: 'fable', upgradeAfterFailedRounds: 3 },
  advisor: 'off',
  stewardEvery: 6,
  stabilityImproverEvery: 7,
  reviewRounds: 4,
  strategyRounds: 2,
  staleLock: 'needs-user',
  gates: ['npm test'],
  gateConcurrency: 3,
  commitTrailer: 'Co-Authored-By: Someone <someone@example.invalid>',
  acceptance: 'on',
};

/** Adds the stored valid work item WI-0055 to the main checkout and commits it. */
async function commitWorkItem(fixture: LayerFixture): Promise<void> {
  await copyStoredWorkItemFixture(fixture.root, 'WI-0055');
  await git(fixture, fixture.root, ['add', '--', '.docs']);
  await git(fixture, fixture.root, ['commit', '--quiet', '--no-verify', '-m', 'add WI-0055']);
}

describe('WI-0283 configuration schema, defaults and CLI layers', { timeout: TIMEOUT }, () => {
  // SDLC-TEST-CASE: WI-0283-10000000_TC-SCHEMA
  it('WI-0283-10000000_TC-SCHEMA keeps sdlc-config/v2 closed, describes every key and accepts only policy keys in the committed-file definition', async () => {
    const machine = { schemaRegistryRoot: '/schemas', repositoryRoot: '/repository', repositories: { one: '/one', two: '/two' } };
    const full = { ...machine, ...EVERYTHING };
    expect(await configProblems(full), 'no schema').toEqual([]);
    expect(await configProblems({ schema: CONFIG_V2, ...full }), 'config/v2').toEqual([]);
    expect(await configProblems({ schema: CONFIG_V1, ...full }), 'config/v1 identifier, which the pre-commit hook writes').toEqual([]);

    const schema = JSON.parse(await readFile(join(SDLC_CHECKOUT, 'schemas', 'sdlc-config', 'v2', 'sdlc-config.schema.json'), 'utf8')) as { properties: Record<string, { description?: string }> };
    expect(Object.keys(schema.properties).sort()).toEqual(['schema', ...ALL_KEYS].sort());
    for (const [key, property] of Object.entries(schema.properties)) expect(property.description, key).toMatch(/\S/u);

    for (const [label, document] of [
      ['an unknown top-level key', { unknown: 1 }],
      ['an unknown caps member', { caps: { unknown: 1 } }],
      ['an unknown planner member', { planner: { unknown: 1 } }],
      ['caps.implementer 0', { caps: { implementer: 0 } }],
      ['acceptance "yes"', { acceptance: 'yes' }],
    ] as const) {
      expect((await configProblems(document)).length, label).toBeGreaterThan(0);
    }

    const policy = { schema: CONFIG_V2, gates: ['npm test'], worktreePreparation: ['yarn install'], testRunners: ['vitest'], reviewRounds: 4, strategyRounds: 2, stewardEvery: 6, stabilityImproverEvery: 7, staleLock: 'needs-user', acceptance: 'on', scoring: 'on', modelPolicy: '.sdlc/model-policy.md' };
    expect(Object.keys(policy).filter((key) => key !== 'schema').sort()).toEqual([...POLICY_KEYS].sort());
    expect(await committedFileProblems(policy), 'the seven policy keys').toEqual([]);
    for (const [label, extra] of [
      ['commitTrailer', { commitTrailer: 'x' }],
      ['caps', { caps: { implementer: 2 } }],
      ['schemaRegistryRoot', { schemaRegistryRoot: '/schemas' }],
    ] as const) {
      expect((await committedFileProblems({ ...policy, ...extra })).length, `committed file with ${label}`).toBeGreaterThan(0);
    }
  });

  // SDLC-TEST-CASE: WI-0283-10000000_TC-DEFAULTS-NEUTRAL
  it('WI-0283-10000000_TC-DEFAULTS-NEUTRAL is neutral, complete and the only source of values when no other layer is present', async () => {
    const defaults = JSON.parse(await readFile(join(SDLC_CHECKOUT, 'config', 'defaults.json'), 'utf8')) as Record<string, any>;
    expect(await configProblems(defaults)).toEqual([]);
    expect(defaults.schema).toBe(CONFIG_V2);
    expect(Object.keys(defaults).filter((key) => key !== 'schema').sort()).toEqual([...ORCHESTRATOR_KEYS].sort());
    expect(Object.keys(defaults.caps).sort()).toEqual([...CAPS_KEYS].sort());
    expect(Object.keys(defaults.urgentCaps).sort()).toEqual([...URGENT_CAPS_KEYS].sort());
    expect(Object.keys(defaults.planner).sort()).toEqual([...PLANNER_KEYS].sort());
    expect(defaults.gates, 'no gate').toEqual([]);
    expect(defaults.commitTrailer, 'no trailer').toBe('');

    // No layer but the defaults: both commands report the defaults file's values, every one from `defaults`.
    const fixture = await createLayerFixture();
    const { schema: _schema, ...values } = defaults;
    const shown = await showDocument(fixture, { environment: { SDLC_HOME: fixture.sdlcHome } });
    const printed = await printedDocument(fixture, [], { environment: { SDLC_HOME: fixture.sdlcHome } });
    for (const document of [shown, printed]) {
      expect(await showProblems(document)).toEqual([]);
      expect(document.config).toEqual(values);
      expect(new Set(Object.values(document.origins!))).toEqual(new Set(['defaults']));
      expect(document.layers.filter((layer) => layer.present).map((layer) => layer.layer)).toEqual(['defaults']);
    }
  });

  // SDLC-TEST-CASE: WI-0283-10000000_TC-CLI-LAYERS
  it('WI-0283-10000000_TC-CLI-LAYERS reads the CLI keys through the layers and ignores a broken committed file', async () => {
    const fixture = await createLayerFixture();
    await commitWorkItem(fixture);
    const home = { SDLC_HOME: fixture.sdlcHome };
    const list = (environment: Record<string, string | undefined> = home) => runCli(fixture, ['work-item', 'list'], { environment });
    const validate = (environment: Record<string, string | undefined> = home) => runCli(fixture, ['work-item', 'validate', '--work-item', 'WI-0055'], { environment });
    expect((await list()).code, 'baseline list').toBe(0);
    expect((await validate()).code, 'baseline validate').toBe(0);

    // schemaRegistryRoot only in the per-user repository file: the command reads it (and fails, as the directory holds no schemas).
    const withoutSchemas = join(fixture.parent, 'no-schemas');
    await put(withoutSchemas, 'README.md', 'no schemas here\n');
    const file = await writeUserRepositoryFile(fixture, fixture.sdlcHome, { schemaRegistryRoot: withoutSchemas });
    const userRepository = await runCli(fixture, ['config', 'show', '--origin'], { environment: home });
    expect(userRepository.stdout, userRepository.stderr).toContain(`/schemaRegistryRoot = ${JSON.stringify(withoutSchemas)}  (user-repository)`);
    const fromUserRepository = await validate();
    expect(fromUserRepository.code, 'the per-user repository file is read').not.toBe(0);
    expect(`${fromUserRepository.stdout}${fromUserRepository.stderr}`).toMatch(/schema/iu);
    await rm(file);

    // The same key only in an SDLC_CONFIG layer stamped with the config/v1 identifier, as the pre-commit hook writes it.
    const environmentDirectory = await environmentLayer(fixture, { schema: CONFIG_V1, schemaRegistryRoot: withoutSchemas });
    const accepted = await runCli(fixture, ['config', 'show', '--origin'], { environment: { ...home, SDLC_CONFIG: environmentDirectory } });
    expect(accepted.stdout, accepted.stderr).toContain(`/schemaRegistryRoot = ${JSON.stringify(withoutSchemas)}  (environment)`);
    const fromEnvironment = await validate({ ...home, SDLC_CONFIG: environmentDirectory });
    expect(fromEnvironment.code, 'the config/v1 layer is read').not.toBe(0);
    expect(`${fromEnvironment.stdout}${fromEnvironment.stderr}`).toMatch(/schema/iu);
    expect((await validate()).code, 'without the keys the command works again').toBe(0);

    // A committed .sdlc/config.json that is not valid JSON, then one that sets a machine-scope key.
    await commitFile(fixture, fixture.root, COMMITTED_FILE, '{ not json\n');
    for (const [label, result] of [['list', await list()], ['validate', await validate()]] as const) {
      expect(result.code, `${label} with a broken committed file: ${result.stderr}`).toBe(0);
    }
    const broken = await runCli(fixture, ['config', 'show'], { environment: home });
    expect(broken.code).toBe(1);
    expect(broken.stdout).toBe('');
    expect(broken.stderr).toContain(COMMITTED_FILE);

    await commitFile(fixture, fixture.root, COMMITTED_FILE, { schema: CONFIG_V2, commitTrailer: 'Trailer' });
    for (const [label, result] of [['list', await list()], ['validate', await validate()]] as const) {
      expect(result.code, `${label} with a machine-scope key in the committed file: ${result.stderr}`).toBe(0);
    }
    const machine = await runCli(fixture, ['config', 'show'], { environment: home });
    expect(machine.code).toBe(1);
    expect(machine.stderr).toContain('commitTrailer');
  });

  // SDLC-TEST-CASE: WI-0283-10000000_TC-DEV-REPOSITORY-CONFIG
  it('WI-0283-10000000_TC-DEV-REPOSITORY-CONFIG commits the policy of this repository in .sdlc/config.json and keeps no .claude/sdlc-orchestrator.json', async () => {
    await expect(readFile(join(SDLC_CHECKOUT, LEGACY_FILE), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    const committed = JSON.parse(await readFile(join(SDLC_CHECKOUT, COMMITTED_FILE), 'utf8')) as Record<string, unknown>;
    expect(committed.schema).toBe(CONFIG_V2);
    expect(committed.gates).toEqual(['yarn typecheck', 'yarn build', 'yarn test']);
    expect(Object.keys(committed).filter((key) => key !== 'schema').every((key) => POLICY_KEYS.includes(key))).toBe(true);
    expect(await committedFileProblems(committed)).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0283-10000000_TC-CONFIG-SHOW
  it('WI-0283-10000000_TC-CONFIG-SHOW prints the values, their origins and a cli-config-show/v1 response, and writes nothing', async () => {
    const fixture = await createLayerFixture();
    const userFile = join(fixture.sdlcHome, 'config.json');
    await put(fixture.sdlcHome, 'config.json', { stewardEvery: 8, commitTrailer: 'User trailer', caps: { implementer: 3 } });
    await writeUserRepositoryFile(fixture, fixture.sdlcHome, { gates: ['npm test'], reviewRounds: 5, caps: { reviewer: 2 } });
    await commitFile(fixture, fixture.root, COMMITTED_FILE, { schema: CONFIG_V2, reviewRounds: 6 });
    expect(userFile).toContain(fixture.sdlcHome);
    const environment = { SDLC_HOME: fixture.sdlcHome };

    const snapshot = async () => ({
      files: await directoryState(fixture.root).then((files) => Object.fromEntries(Object.entries(files).filter(([path]) => !path.startsWith('/.git/hooks/') && !path.startsWith('/.git/logs/')))),
      status: await git(fixture, fixture.root, ['status', '--porcelain']),
      refs: await git(fixture, fixture.root, ['for-each-ref']),
      sdlcHome: await directoryState(fixture.sdlcHome),
      home: await directoryState(fixture.home),
    });
    const before = await snapshot();

    const plain = await runCli(fixture, ['config', 'show'], { environment });
    const origin = await runCli(fixture, ['config', 'show', '--origin'], { environment });
    const json = await runCli(fixture, ['config', 'show', '--json'], { environment });
    const both = await runCli(fixture, ['config', 'show', '--origin', '--json'], { environment });
    for (const result of [plain, origin, json, both]) expect([result.code, result.stderr]).toEqual([0, '']);

    // Plain: one line per value; no origin without --origin; the origin of each line with it.
    const lines = plain.stdout.trimEnd().split('\n');
    expect(lines).toContain('/reviewRounds = 6');
    expect(lines).toContain('/gates = ["npm test"]');
    expect(lines).toContain('/caps/implementer = 3');
    expect(lines.some((line) => line.includes('(') && line.endsWith(')'))).toBe(false);
    const originLines = origin.stdout.trimEnd().split('\n');
    expect(originLines).toContain('/reviewRounds = 6  (repository)');
    expect(originLines).toContain('/gates = ["npm test"]  (user-repository)');
    expect(originLines).toContain('/stewardEvery = 8  (user)');
    expect(originLines).toContain('/caps/implementer = 3  (user)');
    expect(originLines).toContain('/caps/reviewer = 2  (user-repository)');
    expect(originLines).toContain('/caps/planner = 2  (defaults)');
    expect(originLines.map((line) => line.replace(/ {2}\([a-z-]+\)$/u, ''))).toEqual(lines);

    // JSON: the origins only with --origin, both validate against the closed schema.
    const jsonDocument = JSON.parse(json.stdout) as Record<string, any>;
    const bothDocument = JSON.parse(both.stdout) as Record<string, any>;
    expect(await showProblems(jsonDocument)).toEqual([]);
    expect(await showProblems(bothDocument)).toEqual([]);
    expect(jsonDocument.origins).toBeUndefined();
    expect(bothDocument.origins['/reviewRounds']).toBe('repository');
    expect(bothDocument.config).toEqual(jsonDocument.config);
    expect(bothDocument.repository).toBe(fixture.root);
    expect(bothDocument.layers.map((layer: { layer: string }) => layer.layer)).toEqual([...LAYER_NAMES].slice(0, 5));
    expect(bothDocument.layers.map((layer: { present: boolean }) => layer.present)).toEqual([true, true, true, true, false]);

    expect(await snapshot(), 'the command wrote nothing').toEqual(before);

    const unknown = await runCli(fixture, ['config', 'show', '--bogus'], { environment });
    expect(unknown.code).not.toBe(0);
    expect(unknown.stdout).toBe('');
    expect(unknown.stderr).toContain('Unknown option: --bogus');
  });
});
