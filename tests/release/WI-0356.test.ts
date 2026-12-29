import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { validateAgainstSchema } from '../../src/core/work-item-validation.js';

// WI-0356: the seven schemas of the release stage contract (.docs/release-stage-contract.md). Every document a test
// validates is a value built here or an example of a schema file; nothing is read from this repository's `.docs`.

type Json = Record<string, any>;

const NAMES = [
  'release-config', 'release-stage-config', 'release-environment', 'release-description',
  'release-event', 'release-invocation-output', 'release-stage-receipt',
] as const;
type Name = (typeof NAMES)[number];

const schemaPath = (name: Name): string => `sdlc-${name}/v1/sdlc-${name}.schema.json`;
const schemaId = (name: Name): string => `https://schemas.handschuh.dev/sdlc/${name}/v1`;

async function schemaDocument(name: Name): Promise<Json> {
  return JSON.parse(await readFile(join(process.cwd(), 'schemas', schemaPath(name)), 'utf8')) as Json;
}

const findings = (name: Name, value: unknown): Promise<string[]> => validateAgainstSchema(schemaPath(name), value);

async function accepts(name: Name, value: unknown, label: string): Promise<void> {
  expect(await findings(name, value), `${label}: accepted`).toEqual([]);
}

async function rejects(name: Name, value: unknown, label: string): Promise<void> {
  expect((await findings(name, value)).length, `${label}: rejected`).toBeGreaterThan(0);
}

const clone = <T>(value: T): T => structuredClone(value);

/** A copy of `value` with `change` applied to it. */
function changed(value: Json, change: (copy: Json) => void): Json {
  const copy = clone(value);
  change(copy);
  return copy;
}

const COMMIT = '0123456789abcdef0123456789abcdef01234567';
const HASH = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

const STAGE_STEPS = {
  release: ['check', 'create', 'push'],
  package: ['build', 'collect', 'store'],
  publish: ['check', 'upload', 'verify'],
  deploy: ['apply', 'health'],
} as const;
type Stage = keyof typeof STAGE_STEPS;
const STAGES = Object.keys(STAGE_STEPS) as Stage[];

function configuration(members: Json = {}): Json {
  return { schema: schemaId('release-config'), ...members };
}

function phases(): Json {
  const two = (prefix: string): Json[] => [`echo ${prefix}-1`, { id: `${prefix}-2`, run: ['echo', prefix] }];
  return { pre: two('pre'), action: two('action'), post: two('post') };
}

const RETRY = { attempts: 3, delay: 5, backoff: 2, retryOn: [75, 1, 'timeout'] };

/** Every setting release.json accepts on a stage, on each step, and on a destination or environment. */
function fullStage(stage: Stage): Json {
  const steps = Object.fromEntries(STAGE_STEPS[stage].map((step) => [step, phases()]));
  const own = { ...phases(), retry: clone(RETRY) };
  if (stage === 'publish') return { ...own, destinations: { github: { ...own, ...steps }, mirror: { ...own, ...steps } } };
  if (stage === 'deploy') return { ...own, environments: { staging: { ...own, ...steps }, production: { ...own, ...steps } } };
  return { ...own, ...steps };
}

function completeConfiguration(): Json {
  return configuration(Object.fromEntries(STAGES.map((stage) => [stage, fullStage(stage)])));
}

/** The place in `copy` that holds the steps of `stage`: the stage, or one destination or environment of it. */
function stepHolder(copy: Json, stage: Stage): Json {
  if (stage === 'publish') return copy.publish.destinations.github;
  if (stage === 'deploy') return copy.deploy.environments.production;
  return copy[stage];
}

function invocation(members: Json = {}): Json {
  return {
    id: 'upload', run: './upload.sh', timeLimit: 600, workingDirectory: 'scripts',
    variables: [{ name: 'REGISTRY' }, { name: 'REGISTRY_TOKEN', secret: true }], ...members,
  };
}

/** A release configuration whose package stage holds `entry` in the given phase. */
function withInvocation(phase: 'pre' | 'action' | 'post', entry: unknown): Json {
  return configuration({ package: { [phase]: [entry] } });
}

function fileEntry(name: string = 'app-1.4.0.tgz'): Json {
  return { name, sha256: HASH, location: `store/1.4.0/${name}`, size: 1024, platform: 'any' };
}

function description(): Json {
  return {
    schema: schemaId('release-description'), repository: 'github.com/example/app', branch: 'main', sourceCommit: COMMIT,
    version: '1.4.0', previousRelease: { version: '1.3.0', commit: COMMIT, source: 'tag' },
    completedWorkItems: [{ id: 'WI-0001', impact: 'minor' }, { id: 'WI-0002', impact: null }],
    commit: COMMIT, tag: { name: '1.4.0', object: COMMIT }, remote: 'origin',
  };
}

const DESCRIPTION_REQUIRED = ['schema', 'repository', 'branch', 'sourceCommit'];

function reports(): Record<Stage, Json> {
  return {
    release: { stage: 'release', version: '1.4.0', commit: COMMIT, tag: { name: '1.4.0', object: COMMIT } },
    package: { stage: 'package', files: [fileEntry()] },
    publish: { stage: 'publish', files: [fileEntry()] },
    deploy: { stage: 'deploy', files: [fileEntry()] },
  };
}

function output(members: Json): Json {
  return { schema: schemaId('release-invocation-output'), ...members };
}

function target(stage: Stage): Json {
  if (stage === 'publish') return { destination: 'github' };
  if (stage === 'deploy') return { environment: 'production' };
  return {};
}

function event(stage: Stage, phase: 'pre' | 'action' | 'post' = 'action'): Json {
  const context: Json = { id: 'repository-1', phase, attempt: 1, key: 'k-7f3a' };
  if (phase === 'post') context.result = { status: 'success', duration: 12.5, attempts: 2 };
  return {
    schema: schemaId('release-event'), stage, step: STAGE_STEPS[stage][0], ...target(stage), invocation: context,
    release: description(), previous: [{ step: STAGE_STEPS[stage][0], phase: 'pre', id: 'lint', values: { anyMember: [1] } }],
  };
}

function receipt(stage: Stage): Json {
  const step = STAGE_STEPS[stage][0];
  return {
    schema: schemaId('release-stage-receipt'), run: '0123456789abcdef0123456789abcdef',
    release: { repository: 'github.com/example/app', version: '1.4.0', commit: COMMIT, tag: { name: '1.4.0', object: COMMIT } },
    stage, ...target(stage), configurationCommit: COMMIT, result: 'success',
    startedAt: '2026-12-23T10:00:00Z', finishedAt: '2026-12-23T10:05:00Z',
    files: [fileEntry('app-1.4.0.tgz'), fileEntry('app-1.4.0.zip')],
    attempts: [
      { step, phase: 'action', id: 'repository-1', layer: 'repository', attempt: 1, outcome: 'timeout' },
      { step, phase: 'action', id: 'repository-1', layer: 'repository', attempt: 2, outcome: 'success', exitCode: 0, duration: 3 },
    ],
    overrides: [{ overridden: 'invocation build.pre.lint', reason: 'The linter service is down.' }],
  };
}

/** The unchanged document validates, and it is rejected with one unknown member added to the object `at` selects. */
async function closedAt(name: Name, document: Json, at: (copy: Json) => Json, label: string): Promise<void> {
  await accepts(name, document, `${label} (unchanged)`);
  await rejects(name, changed(document, (copy) => { at(copy).unknownMember = true; }), label);
}

describe('the release stage contract schemas (WI-0356)', () => {
  // SDLC-TEST-CASE: WI-0356-10000000_TC-EXAMPLES-VALIDATE
  it('WI-0356-10000000_TC-EXAMPLES-VALIDATE gives each schema its versioned $id and valid examples, with the normal case and the full control', async () => {
    for (const name of NAMES) {
      const schema = await schemaDocument(name);
      expect(schema.$id, name).toBe(schemaId(name));
      expect((schema.examples as Json[]).length, `${name} has examples`).toBeGreaterThan(0);
      for (const [index, example] of (schema.examples as Json[]).entries()) await accepts(name, example, `${name} example ${index}`);
    }
    const examples = (await schemaDocument('release-config')).examples as Json[];
    const stagesOf = (example: Json): Json[] => STAGES.flatMap((stage) => (example[stage] ? [example[stage] as Json] : []));
    /** The stage objects of an example with their destinations and environments. */
    const holders = (example: Json): Json[] => stagesOf(example).flatMap((stage) => [stage, ...Object.values(stage.destinations ?? {}), ...Object.values(stage.environments ?? {})] as Json[]);
    const stepNames = new Set<string>(Object.values(STAGE_STEPS).flat());
    const stepsOf = (holder: Json): unknown[] => Object.entries(holder).flatMap(([key, value]) => (stepNames.has(key) ? [value] : []));
    const entriesOf = (value: Json): unknown[] => ['pre', 'action', 'post'].flatMap((phase) => (value[phase] as unknown[] | undefined) ?? []);
    const allEntries = (example: Json): unknown[] => holders(example).flatMap((holder) => [
      ...entriesOf(holder), ...stepsOf(holder).flatMap((step) => (typeof step === 'string' ? [step] : entriesOf(step as Json))),
    ]);

    const short = examples.filter((example) => {
      const steps = holders(example).flatMap(stepsOf);
      return steps.length > 0 && steps.every((step) => typeof step === 'string') && allEntries(example).every((entry) => typeof entry === 'string');
    });
    expect(short.length, 'an example in which every configured step is a plain string').toBeGreaterThan(0);

    const full = examples.filter((example) => {
      const replacesStep = holders(example).flatMap(stepsOf).some((step) => typeof step === 'string' || (step as Json).action !== undefined);
      const replacesStage = holders(example).some((holder) => holder.action !== undefined);
      const controlled = allEntries(example).some((entry) => {
        const object = entry as Json;
        return typeof entry === 'object' && object.timeLimit !== undefined && object.workingDirectory !== undefined
          && (object.variables as Json[] | undefined)?.some((variable) => variable.secret === true)
          && object.onFailure !== undefined && object.condition !== undefined && object.retry !== undefined;
      });
      return replacesStep && replacesStage && controlled;
    });
    expect(full.length, 'an example that uses every control').toBeGreaterThan(0);
  });

  // SDLC-TEST-CASE: WI-0356-10000000_TC-CLOSED
  it('WI-0356-10000000_TC-CLOSED rejects an unknown member at the root of every schema and in each object with fixed members', async () => {
    const roots: Array<[Name, Json]> = [
      ['release-config', completeConfiguration()],
      ['release-stage-config', { schema: schemaId('release-stage-config'), package: fullStage('package') }],
      ['release-environment', { schema: schemaId('release-environment'), apply: './deploy.sh' }],
      ['release-description', description()],
      ['release-event', event('publish')],
      ['release-invocation-output', output({ report: reports().package })],
      ['release-stage-receipt', receipt('publish')],
    ];
    for (const [name, document] of roots) await closedAt(name, document, (copy) => copy, `${name} root`);

    const full = completeConfiguration();
    await closedAt('release-config', full, (copy) => copy.package, 'a stage');
    await closedAt('release-config', full, (copy) => copy.publish, 'the publish stage');
    await closedAt('release-config', full, (copy) => copy.deploy, 'the deploy stage');
    await closedAt('release-config', full, (copy) => copy.package.build, 'a step');
    await closedAt('release-config', full, (copy) => copy.publish.destinations.github.upload, 'a step of a destination');
    await closedAt('release-config', full, (copy) => copy.package.pre[1], 'an invocation');
    await closedAt('release-config', full, (copy) => copy.package.post[1], 'a post invocation');
    await closedAt('release-config', withInvocation('action', invocation()), (copy) => copy.package.action[0].variables[0], 'a variable');
    await closedAt('release-config', full, (copy) => copy.package.retry, 'a retry setting');
    await closedAt('release-config', withInvocation('action', invocation({ retry: RETRY })), (copy) => copy.package.action[0].retry, 'a retry setting of an invocation');
    await closedAt('release-config', full, (copy) => copy.publish.destinations.github, 'a destination');
    await closedAt('release-config', full, (copy) => copy.deploy.environments.staging, 'an environment');
    await closedAt('release-config', configuration({ central: { version: '1.0.0', hash: HASH } }), (copy) => copy.central, 'the central pin');
    await closedAt('release-stage-receipt', receipt('publish'), (copy) => copy.attempts[0], 'an attempt');
    await closedAt('release-stage-receipt', receipt('publish'), (copy) => copy.overrides[0], 'an override');
    await closedAt('release-stage-receipt', receipt('publish'), (copy) => copy.files[0], 'a file entry of a receipt');
    await closedAt('release-stage-receipt', receipt('publish'), (copy) => copy.release, 'the release a receipt names');
    await closedAt('release-invocation-output', output({ report: reports().publish }), (copy) => copy.report.files[0], 'a file entry of a report');
    for (const stage of STAGES) await closedAt('release-invocation-output', output({ report: reports()[stage] }), (copy) => copy.report, `the ${stage} report`);
    await closedAt('release-event', event('deploy', 'post'), (copy) => copy.invocation, 'the invocation of an event');
    await closedAt('release-event', event('deploy', 'post'), (copy) => copy.invocation.result, 'the result of a post event');
    await closedAt('release-event', event('package'), (copy) => copy.previous[0], 'an earlier result of an event');
    await closedAt('release-event', event('package'), (copy) => copy.release, 'the description of an event');
    await closedAt('release-description', description(), (copy) => copy.tag, 'the tag');
    await closedAt('release-description', description(), (copy) => copy.previousRelease, 'the previous release');
    await closedAt('release-description', description(), (copy) => copy.completedWorkItems[0], 'a completed work item');
  });

  // SDLC-TEST-CASE: WI-0356-10000000_TC-STAGES-AND-STEPS
  it('WI-0356-10000000_TC-STAGES-AND-STEPS accepts the four stages with their named steps and no other stage or step', async () => {
    const complete = configuration({
      release: { check: 'a', create: 'b', push: 'c' },
      package: { build: 'a', collect: 'b', store: 'c' },
      publish: { destinations: { github: { check: 'a', upload: 'b', verify: 'c' }, mirror: { check: 'a', upload: 'b', verify: 'c' } } },
      deploy: { environments: { staging: { apply: 'a', health: 'b' }, production: { apply: 'a', health: 'b' } } },
    });
    await accepts('release-config', complete, 'the complete configuration');
    const variants: Array<[string, (copy: Json) => void]> = [
      ['the stage update', (copy) => { copy.update = {}; }],
      ['another unknown stage', (copy) => { copy.announce = {}; }],
      ['build under release', (copy) => { copy.release.build = 'a'; }],
      ['push under package', (copy) => { copy.package.push = 'a'; }],
      ['apply under a destination', (copy) => { copy.publish.destinations.github.apply = 'a'; }],
      ['upload under an environment', (copy) => { copy.deploy.environments.staging.upload = 'a'; }],
      ['a step directly under publish', (copy) => { copy.publish.upload = 'a'; }],
      ['a step directly under deploy', (copy) => { copy.deploy.apply = 'a'; }],
    ];
    for (const [label, change] of variants) await rejects('release-config', changed(complete, change), label);
  });

  // SDLC-TEST-CASE: WI-0356-10000000_TC-PHASES-AND-REPLACEMENT
  it('WI-0356-10000000_TC-PHASES-AND-REPLACEMENT accepts pre, action and post on every stage and step and both replacements', async () => {
    await accepts('release-config', completeConfiguration(), 'the three phases with two invocations on every stage and step');
    await accepts('release-config', configuration({ package: { action: ['make all'] } }), 'the whole action of a stage replaced');
    await accepts('release-config', configuration({ package: { build: { action: ['make'] } } }), 'the action of one step replaced');
    for (const stage of STAGES) {
      const step = STAGE_STEPS[stage][0];
      const base = completeConfiguration();
      await rejects('release-config', changed(base, (copy) => { copy[stage].around = ['a']; }), `another phase on the ${stage} stage`);
      await rejects('release-config', changed(base, (copy) => { stepHolder(copy, stage)[step].around = ['a']; }), `another phase on the step ${step} of ${stage}`);
      for (const phase of ['pre', 'action', 'post']) {
        for (const [label, value] of [['one invocation object outside an array', invocation()], ['a number', 3]] as const) {
          await rejects('release-config', changed(base, (copy) => { copy[stage][phase] = value; }), `${stage} ${phase} as ${label}`);
          await rejects('release-config', changed(base, (copy) => { stepHolder(copy, stage)[step][phase] = value; }), `${stage}.${step} ${phase} as ${label}`);
        }
      }
    }
  }, 120_000);

  // SDLC-TEST-CASE: WI-0356-10000000_TC-STAGE-REPORTS
  it('WI-0356-10000000_TC-STAGE-REPORTS defines what each stage reports, accepts returned values and requires a hash for every file', async () => {
    const required: Record<Stage, string[]> = {
      release: ['stage', 'version', 'commit', 'tag'],
      package: ['stage', 'files'],
      publish: ['stage', 'files'],
      deploy: ['stage', 'files'],
    };
    for (const stage of STAGES) {
      await accepts('release-invocation-output', output({ report: reports()[stage] }), `the ${stage} report`);
      for (const member of required[stage]) {
        await rejects('release-invocation-output', output({ report: changed(reports()[stage], (copy) => { delete copy[member]; }) }), `the ${stage} report without ${member}`);
      }
    }
    await accepts('release-invocation-output', output({ values: { digest: HASH, nested: { list: [1, 2] } } }), 'returned values');
    await rejects('release-invocation-output', output({ report: { stage: 'package' } }), 'a report without files');
    await rejects('release-invocation-output', output({ report: { anything: true } }), 'any object as a report');
    for (const stage of ['package', 'publish', 'deploy'] as const) {
      await rejects('release-invocation-output', output({ report: changed(reports()[stage], (copy) => { delete copy.files[0].sha256; }) }), `a ${stage} file without a hash`);
    }
  });

  // SDLC-TEST-CASE: WI-0356-10000000_TC-INVOCATION-SHAPE
  it('WI-0356-10000000_TC-INVOCATION-SHAPE accepts an invocation object with id and run, or a plain string', async () => {
    await accepts('release-config', withInvocation('action', invocation()), 'a shell line');
    await accepts('release-config', withInvocation('action', invocation({ run: ['./upload.sh', '--flag', ''] })), 'an argument list');
    const defective: Array<[string, Json]> = [
      ['without id', changed(invocation(), (copy) => { delete copy.id; })],
      ['without run', changed(invocation(), (copy) => { delete copy.run; })],
      ['with an empty run', invocation({ run: '' })],
      ['with an empty run list', invocation({ run: [] })],
      ['with a number in the run list', invocation({ run: ['echo', 1] })],
    ];
    for (const [label, entry] of defective) await rejects('release-config', withInvocation('action', entry), `an invocation ${label}`);
    for (const phase of ['pre', 'action', 'post'] as const) {
      await accepts('release-config', withInvocation(phase, 'make'), `a plain string in ${phase}`);
      await rejects('release-config', withInvocation(phase, ''), `an empty string in ${phase}`);
    }
    await accepts('release-config', configuration({ package: { build: 'make' } }), 'a plain string as a step');
    await rejects('release-config', configuration({ package: { build: '' } }), 'an empty string as a step');
  });

  // SDLC-TEST-CASE: WI-0356-10000000_TC-FAILURE-AND-CONDITION
  it('WI-0356-10000000_TC-FAILURE-AND-CONDITION accepts the failure effect on every phase and the post condition', async () => {
    for (const phase of ['pre', 'action', 'post'] as const) {
      for (const onFailure of ['stop', 'warn']) await accepts('release-config', withInvocation(phase, invocation({ onFailure })), `${phase} ${onFailure}`);
      await rejects('release-config', withInvocation(phase, invocation({ onFailure: 'ignore' })), `${phase} ignore`);
    }
    for (const condition of ['success', 'failure', 'always']) await accepts('release-config', withInvocation('post', invocation({ condition })), `condition ${condition}`);
    await accepts('release-config', withInvocation('post', invocation()), 'no condition');
    await rejects('release-config', withInvocation('post', invocation({ condition: 'cancelled' })), 'another condition');
  });

  // SDLC-TEST-CASE: WI-0356-10000000_TC-RETRY-SETTINGS
  it('WI-0356-10000000_TC-RETRY-SETTINGS accepts retry settings on an invocation and as the default of a stage, within their limits', async () => {
    await accepts('release-config', withInvocation('action', invocation({ retry: RETRY })), 'on an invocation');
    await accepts('release-config', configuration(Object.fromEntries(STAGES.map((stage) => [stage, { retry: RETRY }]))), 'as the default of each stage');
    await accepts('release-config', withInvocation('action', invocation()), 'without retry settings');
    for (const attempts of [0, -1, 1.5, '2']) {
      await rejects('release-config', withInvocation('action', invocation({ retry: { ...RETRY, attempts } })), `attempts ${JSON.stringify(attempts)}`);
      await rejects('release-config', configuration({ package: { retry: { attempts } } }), `stage attempts ${JSON.stringify(attempts)}`);
    }
    for (const entry of ['failure', 0, 256, 1.5]) {
      await rejects('release-config', withInvocation('action', invocation({ retry: { retryOn: [entry] } })), `retryOn ${JSON.stringify(entry)}`);
    }
  });

  // SDLC-TEST-CASE: WI-0356-10000000_TC-EVENT
  it('WI-0356-10000000_TC-EVENT names stage, phase, invocation, attempt and key, carries the release description and gives a post invocation the result', async () => {
    for (const stage of STAGES) {
      await accepts('release-event', event(stage), `an event of ${stage}`);
      await accepts('release-event', changed(event(stage), (copy) => { delete copy.step; delete copy.previous; }), `a stage event of ${stage}`);
      await rejects('release-event', changed(event(stage), (copy) => { copy.step = stage === 'deploy' ? 'build' : 'apply'; }), `a step ${stage} does not have`);
      const broken: Array<[string, (copy: Json) => void]> = [
        ['the stage', (copy) => { delete copy.stage; }],
        ['the phase', (copy) => { delete copy.invocation.phase; }],
        ['the invocation id', (copy) => { delete copy.invocation.id; }],
        ['the key', (copy) => { delete copy.invocation.key; }],
        ['the attempt number', (copy) => { delete copy.invocation.attempt; }],
        ['the release description', (copy) => { delete copy.release; }],
        ['a required member of the description', (copy) => { delete copy.release.sourceCommit; }],
      ];
      for (const [label, change] of broken) await rejects('release-event', changed(event(stage), change), `${stage} without ${label}`);
    }
    await rejects('release-event', changed(event('publish'), (copy) => { delete copy.destination; }), 'publish without destination');
    await rejects('release-event', changed(event('deploy'), (copy) => { delete copy.environment; }), 'deploy without environment');

    const schema = await schemaDocument('release-event');
    const references: string[] = [];
    const visit = (value: unknown): void => {
      if (!value || typeof value !== 'object') return;
      for (const [key, child] of Object.entries(value)) {
        if (key === '$ref') references.push(child as string);
        visit(child);
      }
    };
    visit(schema);
    expect(references).toContain(schemaId('release-description'));

    for (const stage of STAGES) {
      await accepts('release-event', event(stage, 'post'), `a post event of ${stage}`);
      for (const member of ['status', 'duration', 'attempts']) {
        await rejects('release-event', changed(event(stage, 'post'), (copy) => { delete copy.invocation.result[member]; }), `a ${stage} post event without ${member}`);
      }
      await rejects('release-event', changed(event(stage, 'post'), (copy) => { delete copy.invocation.result; }), `a ${stage} post event without the result`);
    }
  }, 120_000);

  // SDLC-TEST-CASE: WI-0356-10000000_TC-FILES-AND-OMITTED-STAGES
  it('WI-0356-10000000_TC-FILES-AND-OMITTED-STAGES lets release.json hold everything, a stage or environment stand in its own file, and requires no stage', async () => {
    const complete = completeConfiguration();
    await accepts('release-config', complete, 'all four stages, two destinations and two environments');
    await accepts('release-config', configuration(), 'no stage');
    await accepts('release-config', configuration({ package: { build: 'make' } }), 'only package');

    for (const stage of STAGES) {
      await accepts('release-stage-config', { schema: schemaId('release-stage-config'), [stage]: fullStage(stage) }, `the ${stage} stage file`);
      await rejects('release-stage-config', { schema: schemaId('release-stage-config'), [stage]: { ...fullStage(stage), unknownMember: true } }, `the ${stage} stage file with an unknown member`);
    }
    await rejects('release-stage-config', { schema: schemaId('release-stage-config') }, 'a stage file without a stage');
    await rejects('release-stage-config', { schema: schemaId('release-stage-config'), release: {}, package: {} }, 'a stage file with two stages');

    const environment = { schema: schemaId('release-environment'), ...(complete.deploy.environments.production as Json) };
    await accepts('release-environment', environment, 'the environment file');
    await rejects('release-environment', { ...environment, unknownMember: true }, 'the environment file with an unknown member');
  });

  // SDLC-TEST-CASE: WI-0356-10000000_TC-CENTRAL-PIN
  it('WI-0356-10000000_TC-CENTRAL-PIN pins the central layer by version and hash and lets an invocation object carry the required mark', async () => {
    const pinned = configuration({ central: { version: '2.0.0', hash: HASH } });
    await accepts('release-config', pinned, 'the complete pin');
    await rejects('release-config', configuration({ central: { hash: HASH } }), 'a pin without a version');
    await rejects('release-config', configuration({ central: { version: '2.0.0' } }), 'a pin without a hash');
    await rejects('release-config', configuration({ central: { version: '2.0.0', hash: 'abc' } }), 'a pin whose hash is no sha256');
    for (const phase of ['pre', 'action', 'post'] as const) {
      await accepts('release-config', withInvocation(phase, invocation({ required: true })), `a required ${phase} invocation`);
    }
  });

  // SDLC-TEST-CASE: WI-0356-10000000_TC-RECEIPT-ACCEPTS
  it('WI-0356-10000000_TC-RECEIPT-ACCEPTS records the release, stage, destination or environment, configuration commit, attempts and overrides', async () => {
    for (const stage of STAGES) await accepts('release-stage-receipt', receipt(stage), `a ${stage} receipt`);
    await accepts('release-stage-receipt', { ...receipt('release'), files: [], attempts: [], overrides: [], result: 'cancelled' }, 'a receipt without files, attempts or overrides');
  });

  // SDLC-TEST-CASE: WI-0356-10000000_TC-RECEIPT-REJECTS
  it('WI-0356-10000000_TC-RECEIPT-REJECTS rejects a receipt that lacks its release, stage, configuration commit, target, an outcome, an override part or a file hash', async () => {
    for (const stage of STAGES) {
      const valid = receipt(stage);
      await accepts('release-stage-receipt', valid, `the ${stage} receipt`);
      const variants: Array<[string, (copy: Json) => void]> = [
        ['the release', (copy) => { delete copy.release; }],
        ['the repository of the release', (copy) => { delete copy.release.repository; }],
        ['the version of the release', (copy) => { delete copy.release.version; }],
        ['the commit of the release', (copy) => { delete copy.release.commit; }],
        ['the tag of the release', (copy) => { delete copy.release.tag; }],
        ['the tag name', (copy) => { delete copy.release.tag.name; }],
        ['the tag object', (copy) => { delete copy.release.tag.object; }],
        ['its stage', (copy) => { delete copy.stage; }],
        ['the configuration commit', (copy) => { delete copy.configurationCommit; }],
        ['an attempt outcome', (copy) => { delete copy.attempts[0].outcome; }],
        ['what an override overrode', (copy) => { delete copy.overrides[0].overridden; }],
        ['an override reason', (copy) => { delete copy.overrides[0].reason; }],
        ['a file hash', (copy) => { delete copy.files[0].sha256; }],
      ];
      for (const [label, change] of variants) await rejects('release-stage-receipt', changed(valid, change), `${stage} without ${label}`);
    }
    await rejects('release-stage-receipt', changed(receipt('publish'), (copy) => { delete copy.destination; }), 'publish without destination');
    await rejects('release-stage-receipt', changed(receipt('deploy'), (copy) => { delete copy.environment; }), 'deploy without environment');
  }, 120_000);

  // SDLC-TEST-CASE: WI-0356-10000000_TC-RELEASE-DESCRIPTION
  it('WI-0356-10000000_TC-RELEASE-DESCRIPTION names its schema and requires the members every point of a release has', async () => {
    await accepts('release-description', description(), 'the complete description');
    const smallest = Object.fromEntries(DESCRIPTION_REQUIRED.map((member) => [member, description()[member]]));
    await accepts('release-description', smallest, 'the smallest description');
    expect((await schemaDocument('release-description')).required).toEqual(DESCRIPTION_REQUIRED);
    for (const member of DESCRIPTION_REQUIRED) await rejects('release-description', changed(smallest, (copy) => { delete copy[member]; }), `without ${member}`);
    await rejects('release-description', { ...smallest, schema: schemaId('release-event') }, 'another schema identifier');
    await rejects('release-description', { ...smallest, commit: COMMIT }, 'a release commit without version and tag');
  });
});
