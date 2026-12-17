/**
 * Tests of WI-0332, the model-policy contract and its resolver: the model-policy/v1 schema and validator, the five
 * sources of `resolveModelPolicy` and their path rules, and the configuration keys `modelPolicy` and `modelFunction`.
 * Every fixture is a temporary repository with a temporary HOME and sdlc home (tests/support/configuration-layers.ts)
 * or an in-memory document; nothing reads this repository's own `.docs` data, the user's HOME or sdlc home, or the
 * network, and no real agent runs. Nothing in dispatch consults a policy, so these tests call the resolver directly.
 */
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import YAML from 'yaml';
import { MODEL_ALIASES } from '../../.claude/scripts/sdlc-configuration.mjs';
import {
  MODEL_POLICY_SCHEMA, parseModelPolicy, resolveModelPolicy, type ModelPolicy, type ModelPolicyResolution,
} from '../../src/core/model-policy.js';
import { validateAgainstSchema } from '../../src/core/work-item-validation.js';
import {
  addWorktree, commitFile, commitRemoval, committedFileProblems, configProblems, createLayerFixture, environmentLayer, git, put, removeLayerFixtures,
  runCli, SDLC_CHECKOUT, writeUserRepositoryFile, CONFIG_V2, type LayerFixture,
} from '../support/configuration-layers.js';

const TIMEOUT = 120_000;
const POLICY_SCHEMA_PATH = 'model-policy/v1/model-policy.schema.json';
const FILE = 'policy.md';

afterEach(removeLayerFixtures);

type Json = Record<string, any>;

/** The text of a policy file: the policy as YAML front matter, then a Markdown body. */
function text(policy: Json | string, body = 'The policy of the team.\n'): string {
  return `---\n${typeof policy === 'string' ? policy : YAML.stringify(policy)}---\n${body}`;
}

/** FIX-POLICY-DOCUMENTS: a valid complete policy whose rule names carry `tag`, so two policies differ. */
function policy(tag = 'a', upgrade: string | null = 'opus'): Json {
  return {
    schema: MODEL_POLICY_SCHEMA,
    roles: {
      planner: { default: null, upgrade, rules: [{ name: `${tag}-planner`, when: { role: 'planner' }, model: 'haiku' }] },
      implementer: { default: 'sonnet', rules: [{ name: `${tag}-implementer`, when: { 'score.scores.risk.level': 'high' }, model: 'opus' }] },
    },
  };
}

function resolveIn(fixture: LayerFixture, extra: Record<string, string | undefined> = {}, repository = fixture.root): ModelPolicyResolution {
  return resolveModelPolicy({ repository, environment: { SDLC_HOME: fixture.sdlcHome, ...extra }, homeDirectory: fixture.home });
}

function selection(result: ModelPolicyResolution): Extract<ModelPolicyResolution, { ok: true }> {
  if (!result.ok) throw new Error(`refused: ${result.problems.join('; ')}`);
  return result;
}

function refusal(result: ModelPolicyResolution): Extract<ModelPolicyResolution, { ok: false }> {
  if (result.ok) throw new Error(`selected ${result.source} ${String(result.file)}`);
  return result;
}

/** The user file of the fixture's sdlc home. */
const userFile = (fixture: LayerFixture): string => join(fixture.sdlcHome, 'config.json');

/** Writes `policy` as a policy file at the absolute `path`; its text. */
async function writeAbsolute(path: string, content: Json | string): Promise<string> {
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, typeof content === 'string' ? content : text(content));
  return path;
}

describe('WI-0332 the resolver selects one complete policy', { timeout: TIMEOUT }, () => {
  // SDLC-TEST-CASE: WI-0332-10000000_TC-PRECEDENCE
  it('WI-0332-10000000_TC-PRECEDENCE selects the built-in policy, each source alone, and the highest source of all four, by source and not by the merged value', async () => {
    const policies = { explicit: policy('explicit'), conventional: policy('conventional'), userRepository: policy('user-repository'), user: policy('user') };
    // Each source is populated by a function that leaves the other three empty.
    const populate = {
      'committed-explicit': async (fixture: LayerFixture) => {
        await commitFile(fixture, fixture.root, 'policies/explicit.md', text(policies.explicit));
        await commitFile(fixture, fixture.root, '.sdlc/config.json', { modelPolicy: 'policies/explicit.md' });
      },
      'committed-conventional': async (fixture: LayerFixture) => { await commitFile(fixture, fixture.root, '.sdlc/model-policy.md', text(policies.conventional)); },
      'user-repository': async (fixture: LayerFixture) => {
        await writeUserRepositoryFile(fixture, fixture.sdlcHome, { modelPolicy: await writeAbsolute(join(fixture.parent, 'user-repository.md'), policies.userRepository) });
      },
      user: async (fixture: LayerFixture) => { await put(fixture.sdlcHome, 'config.json', { modelPolicy: await writeAbsolute(join(fixture.parent, 'user.md'), policies.user) }); },
    } as const;
    const expected = { 'committed-explicit': policies.explicit, 'committed-conventional': policies.conventional, 'user-repository': policies.userRepository, user: policies.user };

    // The built-in policy: no source, and a policy the validator and the schema accept.
    const empty = await createLayerFixture({ packageLock: false });
    const builtIn = selection(resolveIn(empty));
    expect(builtIn).toMatchObject({ source: 'built-in', file: null, commit: null });
    expect(parseModelPolicy(text(builtIn.policy as unknown as Json), { file: 'built-in' }).problems, 'the validator accepts the built-in policy').toEqual([]);
    expect(await validateAgainstSchema(POLICY_SCHEMA_PATH, builtIn.policy), 'the schema accepts the built-in policy').toEqual([]);

    // Each source alone.
    for (const [source, setup] of Object.entries(populate)) {
      const fixture = await createLayerFixture({ packageLock: false });
      await setup(fixture);
      const result = selection(resolveIn(fixture));
      expect(result.source, `only ${source}`).toBe(source);
      expect(result.policy, `the policy of ${source}`).toEqual(expected[source as keyof typeof expected]);
    }

    // All four, then the selected source removed, one at a time.
    const all = await createLayerFixture({ packageLock: false });
    for (const setup of Object.values(populate)) await setup(all);
    const sequence: Array<[string, unknown]> = [];
    const step = (): void => { const result = selection(resolveIn(all)); sequence.push([result.source, result.policy]); };
    step();
    await commitRemoval(all, all.root, '.sdlc/config.json');
    step();
    await commitRemoval(all, all.root, '.sdlc/model-policy.md');
    step();
    await rm(join(all.sdlcHome, 'repositories'), { recursive: true });
    step();
    await rm(userFile(all));
    step();
    expect(sequence.map(([source]) => source)).toEqual(['committed-explicit', 'committed-conventional', 'user-repository', 'user', 'built-in']);
    expect(sequence.slice(0, 4).map(([, selected]) => selected)).toEqual([policies.explicit, policies.conventional, policies.userRepository, policies.user]);

    // The committed conventional file beats both user files, which the merged value of `modelPolicy` would not.
    const conventional = await createLayerFixture({ packageLock: false });
    await populate['user-repository'](conventional);
    await populate.user(conventional);
    await populate['committed-conventional'](conventional);
    expect(selection(resolveIn(conventional)).source).toBe('committed-conventional');
    expect(selection(resolveIn(conventional)).policy).toEqual(policies.conventional);

    // `modelPolicy` in the SDLC_CONFIG layer is not a source.
    const environment = await createLayerFixture({ packageLock: false });
    const layer = await environmentLayer(environment, { modelPolicy: await writeAbsolute(join(environment.parent, 'environment.md'), policy('environment')) });
    const refused = refusal(resolveIn(environment, { SDLC_CONFIG: layer }));
    expect(refused.source).toBe('environment');
    expect(refused.problems.join('\n')).toContain(join(layer, 'config.json'));
    expect(refused.problems.join('\n')).toContain('modelPolicy');
  });

  // SDLC-TEST-CASE: WI-0332-10000000_TC-REPLACE-NOT-MERGE
  it('WI-0332-10000000_TC-REPLACE-NOT-MERGE replaces the built-in policy whole, needs both roles, ignores the body, and nothing else changes the team decision', async () => {
    const fixture = await createLayerFixture({ packageLock: false });
    const selected = { schema: MODEL_POLICY_SCHEMA, roles: { planner: { default: 'sonnet', rules: [{ name: 'only-rule', when: { round: { min: 2 } }, model: 'opus' }] }, implementer: { default: null, rules: [] } } };
    const body = '# Notes\n\nSome text.\n\n---\nroles:\n  planner: {}\nextends: .sdlc/other.md\n---\n\nroles:\n  implementer:\n    rules: [x]\n';
    await commitFile(fixture, fixture.root, '.sdlc/model-policy.md', text(selected, body));
    const first = selection(resolveIn(fixture));
    expect(first.source).toBe('committed-conventional');
    expect(first.policy, 'the front matter exactly, with an empty implementer rules and no rule of the built-in policy').toEqual(selected);
    expect(first.policy.roles.implementer.rules).toEqual([]);
    expect(first.policy.roles.planner.rules.map((rule) => rule.name)).toEqual(['only-rule']);
    await commitFile(fixture, fixture.root, '.sdlc/model-policy.md', text(selected, ''));
    expect(selection(resolveIn(fixture)).policy, 'the same file without the body').toEqual(first.policy);

    // Variants that are refused, each naming the file and the key.
    const variants: Array<[string, Json, string]> = [
      ['without roles.implementer', { ...selected, roles: { planner: selected.roles.planner } }, 'roles.implementer'],
      ['without roles.planner', { ...selected, roles: { implementer: selected.roles.implementer } }, 'roles.planner'],
      ['with a top-level extends', { ...selected, extends: '.sdlc/base.md' }, 'extends'],
      ['with an unknown key in a role', { ...selected, roles: { ...selected.roles, planner: { ...selected.roles.planner, extends: 'x' } } }, 'roles.planner.extends'],
      ['with an unknown key in a rule', { ...selected, roles: { ...selected.roles, planner: { ...selected.roles.planner, rules: [{ ...selected.roles.planner.rules[0], extends: 'x' }] } } }, 'rules[0].extends'],
    ];
    for (const [label, variant, key] of variants) {
      await commitFile(fixture, fixture.root, '.sdlc/model-policy.md', text(variant));
      const refused = refusal(resolveIn(fixture));
      expect(refused.source, label).toBe('committed-conventional');
      expect(refused.problems.join('\n'), label).toContain('.sdlc/model-policy.md');
      expect(refused.problems.join('\n'), label).toContain(key);
    }

    // A work item's data and the user files change nothing while a committed source applies.
    await commitFile(fixture, fixture.root, '.sdlc/model-policy.md', text(selected));
    const before = selection(resolveIn(fixture));
    const other = policy('other');
    await commitFile(fixture, fixture.root, 'other-policy.md', text(other));
    await commitFile(fixture, fixture.root, '.docs/work-items/WI-0001/policy.md', text(policy('work-item')));
    await commitFile(fixture, fixture.root, '.docs/work-items/WI-0001/work-item-request.md', '---\ntitle: A request\npriority: medium\nworkItemOverrides:\n  modelPolicy: other-policy.md\n---\n\nThe request.\n');
    await put(fixture.sdlcHome, 'config.json', { modelPolicy: await writeAbsolute(join(fixture.parent, 'user.md'), policy('user')) });
    await writeUserRepositoryFile(fixture, fixture.sdlcHome, { modelPolicy: await writeAbsolute(join(fixture.parent, 'user-repository.md'), policy('user-repository')) });
    const after = selection(resolveIn(fixture));
    expect(after.source).toBe('committed-conventional');
    expect(after.policy).toEqual(before.policy);
  });

  // SDLC-TEST-CASE: WI-0332-10000000_TC-PATH-RULES
  it('WI-0332-10000000_TC-PATH-RULES follows the path rules and reads only the primary-branch commit', async () => {
    const fixture = await createLayerFixture({ packageLock: false });
    const valid = policy('valid');
    await commitFile(fixture, fixture.root, 'policies/valid.md', text(valid));
    await commitFile(fixture, fixture.root, 'policies/sub/inner.md', text(valid));
    const absolute = await writeAbsolute(join(fixture.parent, 'absolute', 'valid.md'), valid);
    await symlink(join('policies', 'valid.md'), join(fixture.root, 'link-policy.md'));
    await symlink('policies', join(fixture.root, 'link-directory'));
    await git(fixture, fixture.root, ['add', '--', 'link-policy.md', 'link-directory']);
    await git(fixture, fixture.root, ['commit', '--quiet', '--no-verify', '-m', 'add symbolic links']);
    await put(fixture.root, 'untracked.md', text(valid));
    const head = (): Promise<string> => git(fixture, fixture.root, ['rev-parse', 'master']);
    const committedSetting = (path: string) => commitFile(fixture, fixture.root, '.sdlc/config.json', { modelPolicy: path });
    const clearSettings = async () => { await rm(userFile(fixture), { force: true }); await rm(join(fixture.sdlcHome, 'repositories'), { recursive: true, force: true }); };

    // Accepted: repository-relative from every layer, absolute from the user layers.
    await committedSetting('policies/sub/inner.md');
    expect(selection(resolveIn(fixture))).toMatchObject({ source: 'committed-explicit', file: 'policies/sub/inner.md', commit: await head(), policy: valid });
    await commitRemoval(fixture, fixture.root, '.sdlc/config.json');
    for (const [source, write] of [
      ['user-repository', (value: Json) => writeUserRepositoryFile(fixture, fixture.sdlcHome, value)],
      ['user', (value: Json) => put(fixture.sdlcHome, 'config.json', value)],
    ] as const) {
      await clearSettings();
      await write({ modelPolicy: 'policies/valid.md' });
      expect(selection(resolveIn(fixture)), `${source} relative`).toMatchObject({ source, file: 'policies/valid.md', commit: await head(), policy: valid });
      await clearSettings();
      await write({ modelPolicy: absolute });
      expect(selection(resolveIn(fixture)), `${source} absolute`).toMatchObject({ source, file: absolute, commit: null, policy: valid });
    }
    await clearSettings();

    // Refused from the committed file: each names the layer's file, `modelPolicy` and the path.
    for (const [path, reason] of [
      [absolute, 'absolute path'],
      ['policies/../policies/valid.md', '".." segment'],
      ['policies', 'directory'],
      ['untracked.md', 'not tracked'],
      ['missing.md', 'not tracked'],
      ['link-policy.md', 'symbolic link'],
      ['link-directory/valid.md', 'symbolic link'],
    ] as const) {
      await committedSetting(path);
      const refused = refusal(resolveIn(fixture));
      expect(refused.source, path).toBe('committed-explicit');
      const problems = refused.problems.join('\n');
      expect(problems, path).toContain('.sdlc/config.json');
      expect(problems, path).toContain('modelPolicy');
      expect(problems, path).toContain(path);
      expect(problems.toLowerCase(), path).toContain(reason.toLowerCase());
    }
    await commitRemoval(fixture, fixture.root, '.sdlc/config.json');

    // Refused from a user file: a symbolic link, a path below one, a directory, and a path with `..`.
    await symlink(absolute, join(fixture.parent, 'link-absolute.md'));
    await symlink(join(fixture.parent, 'absolute'), join(fixture.parent, 'link-absolute-directory'));
    for (const [path, reason] of [
      [join(fixture.parent, 'link-absolute.md'), 'symbolic link'],
      [join(fixture.parent, 'link-absolute-directory', 'valid.md'), 'symbolic link'],
      [join(fixture.parent, 'absolute'), 'directory'],
      [`${join(fixture.parent, 'absolute')}/../absolute/valid.md`, '".." segment'],
      [join(fixture.parent, 'absolute', 'missing.md'), 'does not exist'],
      ['link-policy.md', 'symbolic link'],
    ] as const) {
      await put(fixture.sdlcHome, 'config.json', { modelPolicy: path });
      const refused = refusal(resolveIn(fixture));
      expect(refused.source, path).toBe('user');
      const problems = refused.problems.join('\n');
      expect(problems, path).toContain(userFile(fixture));
      expect(problems, path).toContain('modelPolicy');
      expect(problems, path).toContain(path);
      expect(problems.toLowerCase(), path).toContain(reason.toLowerCase());
    }
    await clearSettings();

    // The conventional file as a symbolic link is refused, naming the file.
    const linked = await createLayerFixture({ packageLock: false });
    await commitFile(linked, linked.root, 'policies/valid.md', text(valid));
    await mkdir(join(linked.root, '.sdlc'), { recursive: true });
    await symlink(join('..', 'policies', 'valid.md'), join(linked.root, '.sdlc', 'model-policy.md'));
    await git(linked, linked.root, ['add', '--', '.sdlc/model-policy.md']);
    await git(linked, linked.root, ['commit', '--quiet', '--no-verify', '-m', 'link the conventional file']);
    const linkRefusal = refusal(resolveIn(linked));
    expect(linkRefusal.source).toBe('committed-conventional');
    expect(linkRefusal.problems.join('\n')).toContain('.sdlc/model-policy.md');
    expect(linkRefusal.problems.join('\n').toLowerCase()).toContain('symbolic link');

    // Planning and context branches, the index and the working tree change nothing.
    await commitFile(fixture, fixture.root, '.sdlc/model-policy.md', text(valid));
    const primary = selection(resolveIn(fixture));
    const different = policy('different');
    for (const branch of ['WI-0001-planning', 'WI-0001-model-policy']) {
      const worktree = await addWorktree(fixture, branch);
      await commitFile(fixture, worktree, '.sdlc/model-policy.md', text(different));
      await commitFile(fixture, worktree, 'policies/other.md', text(different));
      await commitFile(fixture, worktree, '.sdlc/config.json', { modelPolicy: 'policies/other.md' });
    }
    await put(fixture.root, '.sdlc/model-policy.md', text(policy('working-tree')));
    await put(fixture.root, '.sdlc/config.json', { modelPolicy: 'untracked.md' });
    await git(fixture, fixture.root, ['add', '--', '.sdlc/config.json']);
    expect(selection(resolveIn(fixture)), 'from the main checkout').toEqual(primary);
    const planning = join(fixture.parent, 'worktree-WI-0001-planning');
    expect(selection(resolveIn(fixture, {}, planning)), 'from the linked worktree of the planning branch').toEqual(primary);
    expect(primary.commit).toBe(await git(fixture, fixture.root, ['rev-parse', 'master']));
    expect(primary.policy).toEqual(valid);
  });

  // SDLC-TEST-CASE: WI-0332-10000000_TC-NO-FALL-THROUGH
  it('WI-0332-10000000_TC-NO-FALL-THROUGH refuses a failing selected source and selects no lower source', async () => {
    const fixture = await createLayerFixture({ packageLock: false });
    await commitFile(fixture, fixture.root, '.sdlc/model-policy.md', text(policy('conventional')));
    await writeUserRepositoryFile(fixture, fixture.sdlcHome, { modelPolicy: await writeAbsolute(join(fixture.parent, 'user-repository.md'), policy('user-repository')) });
    await put(fixture.sdlcHome, 'config.json', { modelPolicy: await writeAbsolute(join(fixture.parent, 'user.md'), policy('user')) });

    // 1. The committed explicit setting names a path that is not tracked.
    await commitFile(fixture, fixture.root, '.sdlc/config.json', { modelPolicy: 'policies/missing.md' });
    const explicit = refusal(resolveIn(fixture));
    expect(explicit).toMatchObject({ source: 'committed-explicit', file: 'policies/missing.md' });
    expect(explicit.problems.join('\n')).toContain('policies/missing.md');
    expect('policy' in explicit).toBe(false);

    // 2. The conventional file does not validate.
    await commitRemoval(fixture, fixture.root, '.sdlc/config.json');
    await commitFile(fixture, fixture.root, '.sdlc/model-policy.md', text({ ...policy('conventional'), bogus: true }));
    const conventional = refusal(resolveIn(fixture));
    expect(conventional).toMatchObject({ source: 'committed-conventional', file: '.sdlc/model-policy.md' });
    expect(conventional.problems.join('\n')).toContain('.sdlc/model-policy.md');
    expect(conventional.problems.join('\n')).toContain('bogus');

    // 3. The per-user repository file names an absolute file that does not exist, above a valid user setting.
    await commitRemoval(fixture, fixture.root, '.sdlc/model-policy.md');
    const missing = join(fixture.parent, 'missing', 'policy.md');
    await writeUserRepositoryFile(fixture, fixture.sdlcHome, { modelPolicy: missing });
    const userRepository = refusal(resolveIn(fixture));
    expect(userRepository).toMatchObject({ source: 'user-repository', file: missing });
    expect(userRepository.problems.join('\n')).toContain(missing);
  });
});

/** The contract of FIX-POLICY-DOCUMENTS, as a policy file is written. */
function validatorProblems(content: string): readonly string[] {
  return parseModelPolicy(content, { file: FILE }).problems;
}

function withWhen(when: unknown, name = 'rule-under-test'): string {
  const document = policy('when');
  document.roles.planner.rules = [{ name, when, model: 'haiku' }];
  return text(document);
}

describe('WI-0332 the model-policy/v1 validator', { timeout: TIMEOUT }, () => {
  // SDLC-TEST-CASE: WI-0332-10000000_TC-CONTRACT
  it('WI-0332-10000000_TC-CONTRACT accepts the contract and refuses each structural and YAML defect, naming the file and the key', async () => {
    const full = {
      schema: MODEL_POLICY_SCHEMA,
      roles: {
        planner: { default: null, upgrade: 'opus', rules: [{ name: 'shared', when: { role: 'planner' }, model: null }, { name: 'second', when: {}, model: 'fable' }] },
        implementer: { default: 'haiku', rules: [{ name: 'shared', when: { 'score.scores.risk.level': 'high' }, model: 'sonnet' }] },
      },
      function: { module: 'model-policy.mjs', export: 'selectModel', timeoutMs: 5000 },
    };
    const emptyRules = { ...full, roles: { planner: { default: null, rules: [] }, implementer: { default: null, rules: [] } } };
    for (const [label, document] of [['full', full], ['empty rules', emptyRules]] as const) {
      const parsed = parseModelPolicy(text(document), { file: FILE });
      expect(parsed.problems, label).toEqual([]);
      expect(parsed.policy, label).toEqual(document);
      expect(await validateAgainstSchema(POLICY_SCHEMA_PATH, document), `${label}: the schema`).toEqual([]);
    }
    expect(parseModelPolicy(text(full), { file: FILE }).policy as ModelPolicy | undefined, 'the same name in the two roles is accepted').toBeDefined();

    const mutate = (change: (document: Json) => void): string => {
      const document = structuredClone(full) as Json;
      change(document);
      return text(document);
    };
    const base = text(full);
    const variants: Array<[string, string, string[]]> = [
      ['no roles.planner', mutate((d) => { delete d.roles.planner; }), ['roles.planner']],
      ['no roles.implementer', mutate((d) => { delete d.roles.implementer; }), ['roles.implementer']],
      ['no planner default', mutate((d) => { delete d.roles.planner.default; }), ['roles.planner.default']],
      ['no implementer default', mutate((d) => { delete d.roles.implementer.default; }), ['roles.implementer.default']],
      ['no rules', mutate((d) => { delete d.roles.implementer.rules; }), ['roles.implementer.rules']],
      ['gpt-4 as a default', mutate((d) => { d.roles.planner.default = 'gpt-4'; }), ['roles.planner.default', 'must be one of']],
      ['gpt-4 as an upgrade', mutate((d) => { d.roles.planner.upgrade = 'gpt-4'; }), ['roles.planner.upgrade']],
      ['gpt-4 as a rule model', mutate((d) => { d.roles.planner.rules[1].model = 'gpt-4'; }), ['roles.planner.rules[1].model', 'second']],
      ['two planner rules of one name', mutate((d) => { d.roles.planner.rules[1].name = 'shared'; }), ['"shared"', 'roles.planner.rules[1]']],
      ['a function in a role', mutate((d) => { d.roles.planner.function = structuredClone(d.function); }), ['roles.planner.function']],
      ['an upgrade in the implementer', mutate((d) => { d.roles.implementer.upgrade = 'opus'; }), ['roles.implementer.upgrade']],
      ['an unknown key at the top level', mutate((d) => { d.extends = 'x'; }), ['extends']],
      ['an unknown key in a role', mutate((d) => { d.roles.implementer.bogus = 1; }), ['roles.implementer.bogus']],
      ['an unknown key in a rule', mutate((d) => { d.roles.planner.rules[0].bogus = 1; }), ['roles.planner.rules[0].bogus', 'shared']],
      ['an unknown key in the function', mutate((d) => { d.function.bogus = 1; }), ['function.bogus']],
      ['no schema', mutate((d) => { delete d.schema; }), ['schema']],
      ['another schema', mutate((d) => { d.schema = 'https://schemas.handschuh.dev/sdlc/model-policy/v2'; }), ['schema']],
      ['a function without export', mutate((d) => { delete d.function.export; }), ['function.export']],
      ['a repeated YAML key', base.replace(`schema: ${MODEL_POLICY_SCHEMA}\n`, `schema: ${MODEL_POLICY_SCHEMA}\nschema: ${MODEL_POLICY_SCHEMA}\n`), ['"schema"', 'repeated']],
      ['a !!str tag', base.replace('default: haiku', 'default: !!str haiku'), ['tag']],
      ['a custom tag', base.replace('default: haiku', 'default: !custom haiku'), ['!custom']],
      ['an anchor and an alias', base.replace('default: haiku', 'default: &model haiku').replace('upgrade: opus', 'upgrade: *model'), ['anchor', 'alias']],
      ['malformed YAML', '---\nroles: [unclosed\n---\n', ['YAML']],
      ['no front matter', '# A policy\n\nNo front matter.\n', ['front matter']],
      ['unclosed front matter', `---\nschema: ${MODEL_POLICY_SCHEMA}\n`, ['not closed']],
    ];
    for (const [label, content, expectations] of variants) {
      const problems = validatorProblems(content);
      expect(problems.length, `${label}: a problem`).toBeGreaterThan(0);
      for (const problem of problems) expect(problem, `${label}: names the file`).toContain(FILE);
      for (const expectation of expectations) expect(problems.join('\n'), `${label}: ${expectation}`).toContain(expectation);
    }
  });

  // SDLC-TEST-CASE: WI-0332-10000000_TC-WHEN-LOAD-TIME
  it('WI-0332-10000000_TC-WHEN-LOAD-TIME refuses every when defect naming the rule and the path or operator, and accepts every valid condition', () => {
    const valid: Array<[string, unknown]> = [
      ['an empty when', {}],
      ['a custom score key no record holds', { 'score.scores.securityImpact.level': 'high' }],
      ['complexity, risk and levelOfEffort', { 'score.scores.complexity.level': 'routine', 'score.scores.risk.level': ['moderate', 'high'], 'score.scores.levelOfEffort.level': { not: 'high' } }],
      ['planning.tier', { 'planning.tier': 'moderate' }],
      ['planning.complexity.*', { 'planning.complexity.planning': 'high', 'planning.complexity.implementation': ['routine', 'moderate'], 'planning.complexity.testing': { exists: true } }],
      ['planning counts with each operator', {
        'planning.requirements.count': 3, 'planning.testCases.count': [8, 9], 'planning.acceptanceCriteria.count': { min: 1, max: 12 }, 'planning.tasks.count': { min: 2 },
        'planning.strategyRounds.count': { max: 3 },
      }],
      ['planning.upgraded', { 'planning.upgraded': true }],
      ['planning.upgraded negated and existing', { 'planning.upgraded': { not: true } }],
      ['role, stage and round', { role: 'planner', stage: ['plan', 'plan-revise'], round: { min: 0, max: 2 } }],
      ['exists false', { round: { exists: false }, 'score.scores.risk.level': { exists: false } }],
      ['a round scalar', { round: 2 }],
      ['four logical levels of not', { not: { not: { not: { not: { role: 'planner' } } } } }],
      ['four logical levels of any, all and not', { any: [{ all: [{ not: { any: [{ role: 'planner' }] } }] }] }],
      ['any with several members', { any: [{ role: 'planner' }, { round: { min: 3 } }] }],
    ];
    for (const [label, when] of valid) {
      expect(validatorProblems(withWhen(when)), label).toEqual([]);
    }
    // Every leaf of design 4.2 with every operator that fits its type.
    const levelLeaves = ['score.scores.complexity.level', 'score.scores.risk.level', 'score.scores.levelOfEffort.level', 'score.scores.securityImpact.level', 'planning.tier',
      'planning.complexity.planning', 'planning.complexity.implementation', 'planning.complexity.testing'];
    const countLeaves = ['planning.requirements.count', 'planning.testCases.count', 'planning.acceptanceCriteria.count', 'planning.tasks.count', 'planning.strategyRounds.count', 'round'];
    const crossProduct: Array<[string, unknown[]]> = [
      ...levelLeaves.map((leaf): [string, unknown[]] => [leaf, ['moderate', ['routine', 'high'], { not: 'high' }, { exists: true }, { exists: false }]]),
      ...countLeaves.map((leaf): [string, unknown[]] => [leaf, [3, [1, 2], { not: 4 }, { exists: true }, { exists: false }, { min: 1 }, { max: 9 }, { min: 1, max: 9 }, { min: 2, max: 2 }]]),
      ['planning.upgraded', [true, false, [true], { not: false }, { exists: true }, { exists: false }]],
      ['role', ['planner', 'implementer', ['planner', 'implementer'], { not: 'planner' }, { exists: true }, { exists: false }]],
      ['stage', ['implement', ['plan', 'plan-revise'], { not: 'resume' }, { exists: true }, { exists: false }]],
    ];
    for (const [leaf, operands] of crossProduct) {
      for (const operand of operands) expect(validatorProblems(withWhen({ [leaf]: operand })), `${leaf}: ${JSON.stringify(operand)}`).toEqual([]);
    }

    const defects: Array<[string, unknown, string]> = [
      ['an unknown path', { 'score.complexity.level': 'routine' }, 'score.complexity.level'],
      ['an unknown planning path', { 'planning.owner': 'x' }, 'planning.owner'],
      ['a capitalized custom key', { 'score.scores.Risk.level': 'high' }, 'score.scores.Risk.level'],
      ['an unsupported operator', { round: { gt: 1 } }, 'gt'],
      ['an empty list', { 'score.scores.risk.level': [] }, 'score.scores.risk.level'],
      ['a list of a string and a number', { round: ['x', 1] }, 'round'],
      ['a string for a count', { 'planning.requirements.count': 'many' }, 'planning.requirements.count'],
      ['a string for round', { round: '2' }, 'round'],
      ['a number for a level', { 'score.scores.risk.level': 3 }, 'score.scores.risk.level'],
      ['a level outside the scale', { 'score.scores.risk.level': 'extreme' }, 'score.scores.risk.level'],
      ['a string for planning.upgraded', { 'planning.upgraded': 'yes' }, 'planning.upgraded'],
      ['exists with a string', { round: { exists: 'yes' } }, 'exists'],
      ['an infinite min', { round: { min: Infinity } }, 'min'],
      ['a NaN max', { round: { max: Number.NaN } }, 'max'],
      ['a reversed range', { round: { min: 5, max: 1 } }, 'min'],
      ['bounds on a level', { 'score.scores.risk.level': { min: 1 } }, 'min'],
      ['an empty any', { any: [] }, 'any'],
      ['an empty all', { all: [] }, 'all'],
      ['any that is not a list', { any: { role: 'planner' } }, 'any'],
      ['five nested levels', { not: { not: { not: { not: { not: { role: 'planner' } } } } } }, 'not'],
      ['five nested levels of any', { any: [{ any: [{ any: [{ any: [{ any: [{ role: 'planner' }] }] }] }] }] }, 'any'],
      ['a null operand', { round: null }, 'round'],
      ['a condition that is not a mapping', { not: 'planner' }, 'not'],
    ];
    for (const [index, [label, when, expectation]] of defects.entries()) {
      const name = `defect-${index}`;
      const problems = validatorProblems(withWhen(when, name));
      expect(problems.length, `${label}: a problem`).toBeGreaterThan(0);
      const joined = problems.join('\n');
      expect(joined, `${label}: names the rule`).toContain(name);
      expect(joined, `${label}: names ${expectation}`).toContain(expectation);
      for (const problem of problems) expect(problem, `${label}: names the file`).toContain(FILE);
    }
  });

  // SDLC-TEST-CASE: WI-0332-10000000_TC-EXAMPLES-AGREE
  it('WI-0332-10000000_TC-EXAMPLES-AGREE passes the published examples through the validator, with a custom key, a planning count and risk rules first', async () => {
    const schema = JSON.parse(await readFile(join(SDLC_CHECKOUT, 'schemas', POLICY_SCHEMA_PATH), 'utf8')) as Json;
    expect(schema.$id).toBe(MODEL_POLICY_SCHEMA);
    expect([...schema.$defs.Alias.enum]).toEqual([...MODEL_ALIASES, null]);
    const examples: Array<{ origin: string; document: Json }> = [];
    expect(schema.examples.length, 'the schema has examples').toBeGreaterThan(0);
    for (const [index, example] of (schema.examples as Json[]).entries()) {
      expect(parseModelPolicy(text(example), { file: `schema example ${index}` }).problems, `schema example ${index}`).toEqual([]);
      expect(await validateAgainstSchema(POLICY_SCHEMA_PATH, example), `schema example ${index} against the schema`).toEqual([]);
      examples.push({ origin: `schema example ${index}`, document: example });
    }
    const skill = await readFile(join(SDLC_CHECKOUT, 'SKILL.md'), 'utf8');
    const blocks = [...skill.matchAll(/^```[a-z]*\n(---\nschema: https:\/\/schemas\.handschuh\.dev\/sdlc\/model-policy\/v1\n[\s\S]*?)^```$/gmu)].map((match) => match[1]!);
    expect(blocks.length, 'SKILL.md has example policies').toBeGreaterThan(0);
    for (const [index, block] of blocks.entries()) {
      const parsed = parseModelPolicy(block, { file: `SKILL.md example ${index}` });
      expect(parsed.problems, `SKILL.md example ${index}`).toEqual([]);
      examples.push({ origin: `SKILL.md example ${index}`, document: parsed.policy as unknown as Json });
    }

    // The leaves of every rule, at any nesting level.
    const leaves = (when: Json): Array<[string, unknown]> => Object.entries(when).flatMap(([key, operand]) => {
      if (key === 'not') return leaves(operand as Json);
      if (key === 'any' || key === 'all') return (operand as Json[]).flatMap(leaves);
      return [[key, operand] as [string, unknown]];
    });
    const includesRoutine = (operand: unknown): boolean => operand === 'routine' || (Array.isArray(operand) && operand.includes('routine'));
    const all = examples.flatMap(({ document }) => (['planner', 'implementer'] as const).flatMap((role) => document.roles[role].rules as Json[]));
    const allLeaves = all.flatMap((rule) => leaves(rule.when).map(([key]) => key));
    expect(allLeaves.some((key) => /^score\.scores\.(?!complexity\.|risk\.|levelOfEffort\.)[a-z][A-Za-z0-9]*\.level$/u.test(key)), 'a custom score key').toBe(true);
    expect(allLeaves.some((key) => /^planning\.[A-Za-z]+\.count$/u.test(key)), 'a planning count').toBe(true);
    for (const { origin, document } of examples) {
      for (const role of ['planner', 'implementer'] as const) {
        const rules = document.roles[role].rules as Json[];
        const risk = rules.findIndex((rule) => leaves(rule.when).some(([key]) => key === 'score.scores.risk.level'));
        const routine = rules.findIndex((rule) => leaves(rule.when).some(([key, operand]) => (key === 'score.scores.complexity.level' || key === 'score.scores.levelOfEffort.level') && includesRoutine(operand)));
        if (risk >= 0 && routine >= 0) expect(risk, `${origin}, ${role}: the risk rule precedes the routine rule`).toBeLessThan(routine);
      }
    }
  });
});

describe('WI-0332 the configuration keys', { timeout: TIMEOUT }, () => {
  // SDLC-TEST-CASE: WI-0332-10000000_TC-CONFIG-KEYS
  it('WI-0332-10000000_TC-CONFIG-KEYS gives modelPolicy and modelFunction their defaults, schema, checks and scope', async () => {
    const defaults = JSON.parse(await readFile(join(SDLC_CHECKOUT, 'config', 'defaults.json'), 'utf8')) as Json;
    expect(defaults.modelPolicy).toBeNull();
    expect(defaults.modelFunction).toEqual({ timeoutMs: 2000, maxTimeoutMs: 10000 });

    const fixture = await createLayerFixture({ packageLock: false });
    const plain = await runCli(fixture, ['config', 'show']);
    expect(plain.code).toBe(0);
    for (const line of ['/modelPolicy = null', '/modelFunction/timeoutMs = 2000', '/modelFunction/maxTimeoutMs = 10000']) expect(plain.stdout.split('\n')).toContain(line);
    const origins = await runCli(fixture, ['config', 'show', '--origin']);
    for (const line of ['/modelPolicy = null  (defaults)', '/modelFunction/timeoutMs = 2000  (defaults)', '/modelFunction/maxTimeoutMs = 10000  (defaults)']) expect(origins.stdout.split('\n')).toContain(line);

    // The schema.
    for (const document of [{ schema: CONFIG_V2, modelPolicy: '.sdlc/model-policy.md' }, { modelPolicy: null }, { modelFunction: { timeoutMs: 3000, maxTimeoutMs: 5000 } }]) {
      expect(await configProblems(document), JSON.stringify(document)).toEqual([]);
    }
    for (const document of [{ modelFunction: { bogus: 1 } }, { modelPolicy: 5 }, { modelPolicy: '' }, { modelFunction: { timeoutMs: 0 } }, { modelFunction: { maxTimeoutMs: 2.5 } }]) {
      expect((await configProblems(document)).length, JSON.stringify(document)).toBeGreaterThan(0);
    }
    expect(await committedFileProblems({ modelPolicy: '.sdlc/model-policy.md' }), 'the committed file accepts modelPolicy').toEqual([]);
    expect((await committedFileProblems({ modelFunction: { timeoutMs: 1000 } })).length, 'the committed file refuses modelFunction').toBeGreaterThan(0);

    // The checks of the configuration resolution, named by the user file and the key.
    const file = join(fixture.homeSdlc, 'config.json');
    const invalid: Array<[string, Json, string]> = [
      ['an empty modelPolicy', { modelPolicy: '' }, 'modelPolicy'],
      ['a numeric modelPolicy', { modelPolicy: 5 }, 'modelPolicy'],
      ['timeoutMs 0', { modelFunction: { timeoutMs: 0 } }, 'modelFunction.timeoutMs'],
      ['timeoutMs 2.5', { modelFunction: { timeoutMs: 2.5 } }, 'modelFunction.timeoutMs'],
      ['timeoutMs above the default bound', { modelFunction: { timeoutMs: 10001 } }, 'modelFunction.timeoutMs'],
      ['maxTimeoutMs 0', { modelFunction: { maxTimeoutMs: 0 } }, 'modelFunction.maxTimeoutMs'],
      ['an unknown modelFunction member', { modelFunction: { bogus: 1 } }, 'modelFunction.bogus'],
      ['a modelFunction that is not an object', { modelFunction: 3 }, 'modelFunction'],
    ];
    for (const [label, content, key] of invalid) {
      await put(fixture.homeSdlc, 'config.json', content);
      const result = await runCli(fixture, ['config', 'show']);
      expect(result.code, label).toBe(1);
      expect(result.stdout, label).toBe('');
      expect(result.stderr, label).toContain(file);
      expect(result.stderr, label).toContain(key);
    }
    await put(fixture.homeSdlc, 'config.json', { modelPolicy: '.sdlc/team-policy.md', modelFunction: { timeoutMs: 3000, maxTimeoutMs: 5000 } });
    const valid = await runCli(fixture, ['config', 'show', '--origin']);
    expect(valid.code).toBe(0);
    for (const line of ['/modelPolicy = ".sdlc/team-policy.md"  (user)', '/modelFunction/timeoutMs = 3000  (user)', '/modelFunction/maxTimeoutMs = 5000  (user)']) expect(valid.stdout.split('\n')).toContain(line);
    await rm(file);

    // Scope: modelPolicy is a team policy key, modelFunction is machine scope.
    await commitFile(fixture, fixture.root, '.sdlc/config.json', { modelPolicy: '.sdlc/model-policy.md' });
    const committed = await runCli(fixture, ['config', 'show', '--origin']);
    expect(committed.code).toBe(0);
    expect(committed.stdout.split('\n')).toContain('/modelPolicy = ".sdlc/model-policy.md"  (repository)');
    await commitFile(fixture, fixture.root, '.sdlc/config.json', { modelFunction: { timeoutMs: 1000 } });
    const machine = await runCli(fixture, ['config', 'show', '--origin']);
    expect(machine.code).toBe(1);
    expect(machine.stderr).toContain('.sdlc/config.json');
    expect(machine.stderr).toContain('modelFunction');
    await commitFile(fixture, fixture.root, '.sdlc/config.json', {});
    await writeUserRepositoryFile(fixture, fixture.sdlcHome, { modelFunction: { timeoutMs: 1000 } });
    const perUser = await runCli(fixture, ['config', 'show', '--origin'], { environment: { SDLC_HOME: fixture.sdlcHome } });
    expect(perUser.code, perUser.stderr).toBe(0);
    expect(perUser.stdout.split('\n')).toContain('/modelFunction/timeoutMs = 1000  (user-repository)');
  });

  // SDLC-TEST-CASE: WI-0332-10000000_TC-FUNCTION-TIMEOUT-BOUND
  it('WI-0332-10000000_TC-FUNCTION-TIMEOUT-BOUND bounds the function timeout of a policy by the configured maxTimeoutMs', async () => {
    const fixture = await createLayerFixture({ packageLock: false });
    const withTimeout = (timeoutMs: number): Json => ({ ...policy('timeout'), function: { module: 'model-policy.mjs', export: 'selectModel', timeoutMs } });
    for (const timeoutMs of [10000, 1]) {
      await commitFile(fixture, fixture.root, '.sdlc/model-policy.md', text(withTimeout(timeoutMs)));
      const result = selection(resolveIn(fixture));
      expect(result.policy.function?.timeoutMs, `${timeoutMs}`).toBe(timeoutMs);
      expect(result.modelFunction).toEqual({ timeoutMs: 2000, maxTimeoutMs: 10000 });
    }
    for (const timeoutMs of [0, 10001, 1.5]) {
      await commitFile(fixture, fixture.root, '.sdlc/model-policy.md', text(withTimeout(timeoutMs)));
      const refused = refusal(resolveIn(fixture));
      expect(refused.source, `${timeoutMs}`).toBe('committed-conventional');
      expect(refused.problems.join('\n'), `${timeoutMs}`).toContain('.sdlc/model-policy.md');
      expect(refused.problems.join('\n'), `${timeoutMs}`).toContain('function.timeoutMs');
    }

    await put(fixture.sdlcHome, 'config.json', { modelFunction: { timeoutMs: 2000, maxTimeoutMs: 3000 } });
    await commitFile(fixture, fixture.root, '.sdlc/model-policy.md', text(withTimeout(3000)));
    expect(selection(resolveIn(fixture)).policy.function?.timeoutMs, 'at the configured bound').toBe(3000);
    await commitFile(fixture, fixture.root, '.sdlc/model-policy.md', text(withTimeout(5000)));
    const above = refusal(resolveIn(fixture));
    expect(above.problems.join('\n')).toContain('.sdlc/model-policy.md');
    expect(above.problems.join('\n')).toContain('function.timeoutMs');
    expect(above.problems.join('\n')).toContain('3000');
  });
});
