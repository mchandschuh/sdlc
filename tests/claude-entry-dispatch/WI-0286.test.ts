/**
 * Tests of WI-0286: the user setting `sdlcSourceRepository`, the sdlc repository decided from it, the steward lock and
 * the steward state in the sdlc home, and the state command `filing-target`.
 *
 * Every test builds temporary repositories and its own temporary HOME and SDLC_HOME (FIX-SDLC-HOME), runs the commands as
 * child processes with an environment from childEnvironment() (no inherited GIT_ variable, no SDLC_CONFIG), and touches
 * neither this checkout's `.docs` data nor a real `~/.sdlc` or `~/.claude`. The shared helpers come from
 * tests/support/claude-entry-dispatch.ts and tests/support/configuration-layers.ts.
 */
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { repositoryIdentity } from '../../src/core/repository-identity.js';
import { validateAgainstSchema } from '../../src/core/work-item-validation.js';
import {
  childEnvironment, cleanupTemporaryDirectories, commitAll, consumerRepositoryWithWorktree, detachedSdlcRoot, disposableSdlcCheckout, git, ITEMS, listing,
  repositorySnapshot, runNode, runStateScript, scripts, sdlcCheckoutRoot, trackTemporaryDirectory, write, writeUserConfiguration,
} from '../support/claude-entry-dispatch.js';
import { committedFileProblems, configProblems } from '../support/configuration-layers.js';
import { runCliCommand } from '../support/in-process.js';

const TIMEOUT = 120_000;
const FILING_TARGET_SCHEMA = 'sdlc-orchestrator-filing-target/v1/sdlc-orchestrator-filing-target.schema.json';
const FILING_TARGET_ID = 'https://schemas.handschuh.dev/sdlc/orchestrator-filing-target/v1';
const QUEUE = join('.claude', '.scratch', 'sdlc-work-item-new', 'requires-approval');

afterEach(async () => {
  await cleanupTemporaryDirectories();
});

interface Homes {
  /** The HOME of the children. */
  readonly home: string;
  /** The SDLC_HOME of the children; the directory does not exist until a test writes into it. */
  readonly sdlcHome: string;
}

/** FIX-SDLC-HOME: a temporary HOME (empty) and a separate SDLC_HOME (not yet created). */
async function homes(): Promise<Homes> {
  const parent = trackTemporaryDirectory(await realpath(await mkdtemp(join(tmpdir(), 'sdlc-wi0286-homes-'))));
  const home = join(parent, 'home');
  await mkdir(home);
  return { home, sdlcHome: join(parent, 'sdlc-home') };
}

/** A plain Git repository on master with one commit, standing for an sdlc repository the setting names. */
async function plainRepository(name = 'source'): Promise<string> {
  const parent = trackTemporaryDirectory(await realpath(await mkdtemp(join(tmpdir(), 'sdlc-wi0286-plain-'))));
  const root = join(parent, name);
  await mkdir(root);
  await git(root, ['init', '--quiet', '--initial-branch=master']);
  await write(root, 'README.md', `${name}\n`);
  await commitAll(root, 'initial');
  return root;
}

/** `filing-target` of the checkout's state script for `repository`, run in `cwd`. */
function filingTarget(environment: NodeJS.ProcessEnv, repository: string, cwd = repository) {
  return runStateScript(scripts, repository, ['filing-target'], environment, cwd);
}

interface FilingTarget {
  readonly schema: string;
  readonly mode: string;
  readonly sdlcSourceRepository: string | null;
  readonly draftDirectory: string;
}

async function expectValidOutput(stdout: string): Promise<FilingTarget> {
  const output = JSON.parse(stdout) as FilingTarget;
  expect(await validateAgainstSchema(FILING_TARGET_SCHEMA, output, sdlcCheckoutRoot), 'the output validates against the filing-target schema').toEqual([]);
  expect(output.schema).toBe(FILING_TARGET_ID);
  return output;
}

describe('WI-0286 sdlcSourceRepository, the sdlc repository, the steward lock and state, and filing-target', () => {
  // SDLC-TEST-CASE: WI-0286-10000000_TC-SETTING
  it('WI-0286-10000000_TC-SETTING sdlcSourceRepository is a machine-scope key, null by default, read from the user layer without a session and rejected when relative or committed', async () => {
    // The schema accepts the key as a path or null; the committed-file definition rejects it; the default is null.
    expect(await configProblems({ sdlcSourceRepository: '/path/to/sdlc' }), 'an absolute path').toEqual([]);
    expect(await configProblems({ sdlcSourceRepository: null }), 'null').toEqual([]);
    expect(await configProblems({ sdlcSourceRepository: 'relative/path' }), 'a relative path').not.toEqual([]);
    expect(await committedFileProblems({ gates: ['yarn test'] }), 'the committed file without the key').toEqual([]);
    expect(await committedFileProblems({ gates: ['yarn test'], sdlcSourceRepository: '/path/to/sdlc' }), 'the committed file with the key').not.toEqual([]);
    expect(JSON.parse(await readFile(join(sdlcCheckoutRoot, 'config', 'defaults.json'), 'utf8')) as Record<string, unknown>).toHaveProperty('sdlcSourceRepository', null);

    const { home, sdlcHome } = await homes();
    const source = await plainRepository();
    const consumer = (await consumerRepositoryWithWorktree()).root;
    const environment = childEnvironment(home, sdlcHome);
    const userFile = join(sdlcHome, 'config.json');
    const show = (cwd = consumer) => runCliCommand(['config', 'show', '--origin', '--json'], { cwd: cwd, environment });

    // No session was launched for the consumer repository: the user layer alone makes the setting apply.
    await writeUserConfiguration(sdlcHome, { sdlcSourceRepository: source });
    expect(existsSync(join(consumer, '.git', 'sdlc-orchestrator')), 'no session').toBe(false);
    const shown = await show();
    expect(shown.status, shown.stderr).toBe(0);
    const document = JSON.parse(shown.stdout) as { config: Record<string, unknown>; origins: Record<string, string> };
    expect(document.config.sdlcSourceRepository).toBe(source);
    expect(document.origins['/sdlcSourceRepository']).toBe('user');
    const used = await filingTarget(environment, consumer);
    expect(used.status, used.stderr).toBe(0);
    expect((await expectValidOutput(used.stdout)).mode).toBe('source');

    // A relative path and an empty string make both commands fail with a message naming the file and the key.
    for (const value of ['relative/path', '']) {
      await writeUserConfiguration(sdlcHome, { sdlcSourceRepository: value });
      const refusedShow = await show();
      const refusedTarget = await filingTarget(environment, consumer);
      for (const [command, run] of [['config show', refusedShow], ['filing-target', refusedTarget]] as const) {
        expect(run.status, `${command} with ${JSON.stringify(value)}`).toBe(1);
        expect(run.stderr, `${command} names the file`).toContain(userFile);
        expect(run.stderr, `${command} names the key`).toContain('sdlcSourceRepository');
        expect(run.stdout, `${command} prints nothing`).toBe('');
      }
    }

    // The commands the Git hooks run do not check the key where it is not used.
    const list = await runCliCommand(['work-item', 'list', '--json'], { cwd: consumer, environment });
    expect(list.status, list.stderr).toBe(0);

    // Committed in .sdlc/config.json on the primary branch, the key is refused as a machine-scope key.
    await rm(userFile);
    await write(consumer, '.sdlc/config.json', `${JSON.stringify({ sdlcSourceRepository: source })}\n`);
    await commitAll(consumer, 'commit the setting');
    const committed = await show();
    expect(committed.status).toBe(1);
    expect(committed.stderr).toContain('.sdlc/config.json');
    expect(committed.stderr).toContain('sdlcSourceRepository');
    expect(committed.stdout).toBe('');
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0286-10000000_TC-SDLC-REPOSITORY
  it('WI-0286-10000000_TC-SDLC-REPOSITORY the sdlc repository is the one the setting names, not the checkout the scripts run from', async () => {
    const workItemId = 'WI-0001';
    const branch = 'WI-0001-tree-schemas';
    const record = `${JSON.stringify({
      schema: 'https://schemas.handschuh.dev/sdlc/work-item/v4', workItemId, status: 'active', title: 'tree schemas', objective: 'Validate with the schemas of the tree.',
      repository: { root: '/repository', authority: 'local' },
      context: { mergeTarget: { branch: 'master' }, branch: { name: branch, created: true } },
      request: { source: 'conversation', text: 'request', sha256: '0'.repeat(64) },
      scope: [{ name: 'scope', description: 'The change.', reason: 'The request.' }], nonGoals: [],
      requirements: { items: [{ id: `${workItemId}_REQ_001`, name: 'requirement', description: 'A requirement.', reason: 'The request.', acceptanceCriteria: [{ id: `${workItemId}_REQ_001_AC_001`, description: 'A criterion.' }] }] },
      stepsPath: `${ITEMS}/${workItemId}/steps/`, versionSuggestion: { impact: 'minor', rationale: 'A change.', disclaimer: 'Inferred.' },
    }, null, 2)}\n`;

    /** A disposable sdlc checkout with a linked worktree whose branch schemas accept `record`, which master's schemas reject (no context.branch.rationale). */
    const scenario = async (named: boolean) => {
      const { base, sdlc } = await disposableSdlcCheckout({ cli: true });
      const { home, sdlcHome } = await homes();
      const worktree = join(base, 'worktree');
      await git(sdlc, ['worktree', 'add', '--quiet', '-b', branch, worktree, 'master']);
      const schemaPath = join(worktree, 'schemas', 'work-item', 'v4', 'work-item.schema.json');
      const schema = JSON.parse(await readFile(schemaPath, 'utf8')) as { properties: { context: { properties: { branch: { required: string[] } } } } };
      const required = schema.properties.context.properties.branch.required;
      expect(required, 'master requires context.branch.rationale').toContain('rationale');
      schema.properties.context.properties.branch.required = required.filter((name) => name !== 'rationale');
      await writeFile(schemaPath, `${JSON.stringify(schema, null, 2)}\n`);
      await write(worktree, `${ITEMS}/${workItemId}/work-item.json`, record);
      await commitAll(worktree, 'drop rationale from the required properties and add the record');
      if (named) await writeUserConfiguration(sdlcHome, { sdlcSourceRepository: sdlc });
      const environment = childEnvironment(home, sdlcHome);
      const scriptsOfCopy = join(sdlc, '.claude', 'scripts');
      const common = await realpath(join(sdlc, '.git'));
      return {
        sdlcHome, home,
        baseline: () => runStateScript(scriptsOfCopy, sdlc, ['steward-baseline'], environment),
        validate: () => runNode([join(scriptsOfCopy, 'sdlc-orchestrator-state.mjs'), 'validate', '--work-item', workItemId], worktree, environment),
        homeState: join(sdlcHome, 'steward', 'state.json'),
        ownState: join(common, 'sdlc-orchestrator', 'steward.json'),
      };
    };

    const withSetting = await scenario(true);
    const baselineWith = await withSetting.baseline();
    expect(baselineWith.status, baselineWith.stderr).toBe(0);
    expect(existsSync(withSetting.homeState), 'the state is in the sdlc home').toBe(true);
    expect(existsSync(withSetting.ownState), 'no state in the Git common directory').toBe(false);
    const validatedWith = await withSetting.validate();
    expect(validatedWith.status, `${validatedWith.stdout}${validatedWith.stderr}`).toBe(0);

    const without = await scenario(false);
    const baselineWithout = await without.baseline();
    expect(baselineWithout.status, baselineWithout.stderr).toBe(0);
    expect(existsSync(without.ownState), 'the checkout is a consumer: its state is in its Git common directory').toBe(true);
    expect(existsSync(without.homeState), 'no state in the sdlc home').toBe(false);
    expect((await without.validate()).status, 'validate uses the installed schemas').toBe(1);
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0286-10000000_TC-STEWARD-LOCK
  it('WI-0286-10000000_TC-STEWARD-LOCK the steward lock is one lock in the sdlc home, also when the sdlc root is outside every Git repository', async () => {
    const detached = await detachedSdlcRoot();
    const scriptsOfRoot = join(detached.root, '.claude', 'scripts');
    const first = (await consumerRepositoryWithWorktree()).root;
    const second = (await consumerRepositoryWithWorktree()).root;
    const { sdlcHome } = await homes();
    const environment = childEnvironment(detached.home, sdlcHome);
    const lockDirectory = join(sdlcHome, 'steward', 'sdlc-steward.lock');
    const lock = (repository: string, env = environment) => runStateScript(scriptsOfRoot, repository, ['lock', '--name', 'steward', '--owner', 'sdlc-steward'], env);
    const unlock = (repository: string, env = environment) => runStateScript(scriptsOfRoot, repository, ['unlock', '--name', 'steward', '--owner', 'sdlc-steward'], env);
    /** The directories of the lock under `directory` and below, by name. */
    const lockNamed = async (directory: string) => (await listing(directory)).filter((entry) => entry.split('/').some((part) => part === 'sdlc-steward.lock'));

    const acquired = await lock(first);
    expect(acquired.status, acquired.stderr).toBe(0);
    const owner = JSON.parse(await readFile(join(lockDirectory, 'owner.json'), 'utf8')) as { owner: string };
    expect(owner.owner).toBe('sdlc-steward');
    for (const directory of [dirname(first), dirname(second), detached.root]) expect(await lockNamed(directory), `no lock below ${directory}`).toEqual([]);

    const refused = await lock(second);
    expect(refused.status, 'a second repository does not acquire the lock').toBe(2);
    expect(refused.stdout, 'it names the holder').toContain('sdlc-steward');

    const classified = await runNode([
      '--input-type=module', '-e',
      `import { classifyRepository } from ${JSON.stringify(join(scriptsOfRoot, 'sdlc-dispatch-preview.mjs'))}; console.log(JSON.stringify(classifyRepository(process.argv[1]).locks));`, second,
    ], second, environment);
    expect(classified.status, classified.stderr).toBe(0);
    expect((JSON.parse(classified.stdout) as { steward: { owner: string } }).steward.owner, 'the classification reports the holder').toBe('sdlc-steward');

    const released = await unlock(first);
    expect(released.status, released.stderr).toBe(0);
    expect(existsSync(lockDirectory), 'released').toBe(false);

    // Without SDLC_HOME the lock is `<HOME>/.sdlc/steward/sdlc-steward.lock/`.
    const unset = childEnvironment(detached.home, undefined);
    const again = await lock(first, unset);
    expect(again.status, again.stderr).toBe(0);
    expect(existsSync(join(detached.home, '.sdlc', 'steward', 'sdlc-steward.lock', 'owner.json'))).toBe(true);
    expect((await unlock(first, unset)).status).toBe(0);
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0286-10000000_TC-STEWARD-STATE-HOME
  it('WI-0286-10000000_TC-STEWARD-STATE-HOME the sdlc repository\'s steward state and reviewedAt are in SDLC_HOME', async () => {
    const { sdlc } = await disposableSdlcCheckout();
    const { home, sdlcHome } = await homes();
    const consumer = (await consumerRepositoryWithWorktree()).root;
    await writeUserConfiguration(sdlcHome, { sdlcSourceRepository: sdlc });
    const environment = childEnvironment(home, sdlcHome);
    const scriptsOfCopy = join(sdlc, '.claude', 'scripts');
    const stateFile = join(sdlcHome, 'steward', 'state.json');
    const reviewedAt = async (): Promise<number> => Date.parse((JSON.parse(await readFile(stateFile, 'utf8')) as { reviewedAt: string }).reviewedAt);

    const baseline = await runStateScript(scriptsOfCopy, sdlc, ['steward-baseline'], environment);
    expect(baseline.status, baseline.stderr).toBe(0);
    let before = Date.now();
    const reviewed = await runStateScript(scriptsOfCopy, sdlc, ['steward-reviewed', '--work-item', 'WI-0042'], environment);
    expect(reviewed.status, reviewed.stderr).toBe(0);
    const state = JSON.parse(await readFile(stateFile, 'utf8')) as { covered: string[]; reviewedAt: string };
    expect(state.covered, 'the sdlc repository\'s reviewed id').toContain('WI-0042');
    expect(await reviewedAt(), 'reviewedAt of the sdlc repository\'s review').toBeGreaterThanOrEqual(before);

    const consumerBaseline = await runStateScript(scriptsOfCopy, consumer, ['steward-baseline'], environment);
    expect(consumerBaseline.status, consumerBaseline.stderr).toBe(0);
    before = Date.now();
    const consumerReviewed = await runStateScript(scriptsOfCopy, consumer, ['steward-reviewed', '--work-item', 'WI-0004'], environment);
    expect(consumerReviewed.status, consumerReviewed.stderr).toBe(0);
    expect(await reviewedAt(), 'reviewedAt of the consumer\'s review').toBeGreaterThanOrEqual(before);
    expect((JSON.parse(await readFile(stateFile, 'utf8')) as { covered: string[] }).covered, 'the consumer\'s ids are not in the sdlc repository\'s state').not.toContain('WI-0004');
    expect(existsSync(join(home, '.sdlc', 'steward', 'state.json')), 'nothing in <HOME>/.sdlc').toBe(false);
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0286-10000000_TC-FILING-TARGET-SOURCE
  it('WI-0286-10000000_TC-FILING-TARGET-SOURCE filing-target names the sdlc repository\'s requires-approval/ when the setting is set', async () => {
    const source = await plainRepository();
    const sourceWorktree = join(dirname(source), 'source-worktree');
    await git(source, ['worktree', 'add', '--quiet', '-b', 'WI-0001-work', sourceWorktree, 'master']);
    const { root: consumer } = await consumerRepositoryWithWorktree();
    const { home, sdlcHome } = await homes();
    const environment = childEnvironment(home, sdlcHome);
    const main = await realpath(source);

    for (const named of [source, sourceWorktree]) {
      await writeUserConfiguration(sdlcHome, { sdlcSourceRepository: named });
      for (const repository of [consumer, sourceWorktree, source]) {
        const watched = [dirname(consumer), dirname(source), sdlcHome];
        const before = await Promise.all(watched.map((directory) => listing(directory)));
        const snapshots = await Promise.all([consumer, source].map((root) => repositorySnapshot(root)));
        const run = await filingTarget(environment, repository);
        expect(run.status, `${named} in ${repository}: ${run.stderr}`).toBe(0);
        const output = await expectValidOutput(run.stdout);
        expect(output).toEqual({ schema: FILING_TARGET_ID, mode: 'source', sdlcSourceRepository: main, draftDirectory: join(main, QUEUE) });
        expect(await Promise.all(watched.map((directory) => listing(directory))), 'no file is created or changed').toEqual(before);
        expect(await Promise.all([consumer, source].map((root) => repositorySnapshot(root))), 'the repositories are unchanged').toEqual(snapshots);
      }
    }
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0286-10000000_TC-FILING-TARGET-PROPOSAL
  it('WI-0286-10000000_TC-FILING-TARGET-PROPOSAL filing-target names the local draft directory of the repository without the setting', async () => {
    const { root, worktree } = await consumerRepositoryWithWorktree({ worktree: true });
    const { home, sdlcHome } = await homes();
    const identity = await repositoryIdentity(root);
    const directoryName = `${identity.slug}-${identity.id.slice(0, 8)}`;

    for (const [label, sdlcHomeValue, expectedHome] of [['SDLC_HOME set', sdlcHome, sdlcHome], ['SDLC_HOME unset', undefined, join(home, '.sdlc')]] as const) {
      const environment = childEnvironment(home, sdlcHomeValue);
      const expected = join(expectedHome, 'repositories', directoryName, 'drafts');
      const watched = [home, dirname(root), ...(sdlcHomeValue === undefined ? [] : [sdlcHomeValue])];
      const before = await Promise.all(watched.map((directory) => listing(directory)));
      for (const cwd of [root, worktree!]) {
        const run = await filingTarget(environment, cwd);
        expect(run.status, `${label} in ${cwd}: ${run.stderr}`).toBe(0);
        const output = await expectValidOutput(run.stdout);
        expect(output, `${label} in ${cwd}`).toEqual({ schema: FILING_TARGET_ID, mode: 'proposal-only', sdlcSourceRepository: null, draftDirectory: expected });
      }
      expect(existsSync(expected), `${label}: the directory is not created`).toBe(false);
      expect(await Promise.all(watched.map((directory) => listing(directory))), `${label}: no file or directory is created`).toEqual(before);

      // The parent is the per-user repository directory that holds the repository's configuration file.
      const shown = await runCliCommand(['config', 'show', '--origin', '--json'], { cwd: root, environment });
      expect(shown.status, shown.stderr).toBe(0);
      const layers = (JSON.parse(shown.stdout) as { layers: Array<{ layer: string; location: string | null }> }).layers;
      expect(dirname(layers.find((layer) => layer.layer === 'user-repository')?.location ?? ''), `${label}: the per-user repository directory`).toBe(dirname(expected));
    }
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0286-10000000_TC-FILING-TARGET-INVALID
  it('WI-0286-10000000_TC-FILING-TARGET-INVALID filing-target refuses a setting that names no Git repository', async () => {
    const { root } = await consumerRepositoryWithWorktree();
    const { home, sdlcHome } = await homes();
    const environment = childEnvironment(home, sdlcHome);
    const outside = trackTemporaryDirectory(await realpath(await mkdtemp(join(tmpdir(), 'sdlc-wi0286-outside-'))));
    const missing = join(outside, 'does-not-exist');
    for (const path of [missing, outside]) {
      await writeUserConfiguration(sdlcHome, { sdlcSourceRepository: path });
      const watched = [home, sdlcHome, dirname(root), outside];
      const before = await Promise.all(watched.map((directory) => listing(directory)));
      const run = await filingTarget(environment, root);
      expect(run.status, `${path}: ${run.stdout}`).toBe(1);
      expect(run.stdout, 'nothing on standard output').toBe('');
      const lines = run.stderr.split('\n').filter((line) => line.length > 0);
      expect(lines, 'one line on standard error').toHaveLength(1);
      expect(lines[0], 'names the setting').toContain('sdlcSourceRepository');
      expect(lines[0], 'names the path').toContain(path);
      expect(await Promise.all(watched.map((directory) => listing(directory))), 'no file is written').toEqual(before);
    }
  }, TIMEOUT);
});
