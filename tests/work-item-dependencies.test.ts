import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { main } from '../src/cli/main.js';
import { validateAgainstSchema, validateWorkItem, type WorkItemValidationReport } from '../src/core/work-item-validation.js';
import { repositoryIdentifier } from '../src/core/global-reference.js';
import { storedWorkItemFixtures } from './support/work-item-fixture-repository.js';

const execFileAsync = promisify(execFile);
const packageRoot = process.cwd();
const temporaryDirectories: string[] = [];
const QUALIFIED = ['WI-0001', 'WI-0002', 'WI-0003', 'WI-0005'] as const;

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function git(repositoryRoot: string, args: readonly string[]): Promise<void> {
  await execFileAsync('git', ['-C', repositoryRoot, ...args], { encoding: 'utf8' });
}

/**
 * FIX-DEPENDENCY-REPO: a temporary repository on master with qualified work items WI-0001, WI-0002, WI-0003,
 * and WI-0005 (minimal valid work-item v3 records cloned from the stored WI-0055 fixture record) and request-only WI-0004.
 */
async function createDependencyRepository(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'sdlc-work-item-dependencies-'));
  temporaryDirectories.push(root);
  await git(root, ['init', '--quiet', '--initial-branch=master']);
  await git(root, ['config', 'user.email', 'work-item-dependencies-tests@example.invalid']);
  await git(root, ['config', 'user.name', 'work-item dependencies tests']);
  const template = JSON.parse(await readFile(join(storedWorkItemFixtures, 'WI-0055', 'work-item.json'), 'utf8')) as Record<string, any>;
  delete template.dependsOn;
  for (const workItemId of QUALIFIED) {
    const record = structuredClone(template);
    record.workItemId = workItemId;
    record.status = 'planned';
    record.title = `Fixture ${workItemId}`;
    record.repository = { root, authority: 'local' };
    record.context.branch = { name: `${workItemId}-fixture`, created: false, rationale: 'Fixture context branch.' };
    record.stepsPath = `.docs/work-items/${workItemId}/steps/`;
    await mkdir(join(root, '.docs', 'work-items', workItemId, 'steps'), { recursive: true });
    await writeFile(join(root, '.docs', 'work-items', workItemId, 'work-item.json'), `${JSON.stringify(record, null, 2)}\n`);
  }
  await mkdir(join(root, '.docs', 'work-items', 'WI-0004'), { recursive: true });
  await writeFile(join(root, '.docs', 'work-items', 'WI-0004', 'work-item-request.md'), '# Request-only fixture\n\nNot qualified.\n');
  await git(root, ['add', '--', '.']);
  await git(root, ['commit', '--quiet', '-m', 'fixture']);
  return root;
}

async function setDependsOn(root: string, workItemId: string, dependsOn: unknown): Promise<void> {
  const path = join(root, '.docs', 'work-items', workItemId, 'work-item.json');
  const record = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
  if (dependsOn === undefined) delete record.dependsOn;
  else record.dependsOn = dependsOn;
  await writeFile(path, `${JSON.stringify(record, null, 2)}\n`);
}

async function validate(root: string, workItemId = 'WI-0001'): Promise<WorkItemValidationReport> {
  return validateWorkItem(root, workItemId, undefined, packageRoot);
}

function workItemObject(report: WorkItemValidationReport) {
  const object = report.objects.find((candidate) => candidate.objectType === 'work-item');
  expect(object).toBeDefined();
  return object!;
}

function dependencyReferences(report: WorkItemValidationReport) {
  return (report.references ?? []).filter((reference) => reference.path.startsWith('$.dependsOn'));
}

function dependencyFindings(report: WorkItemValidationReport): string[] {
  return workItemObject(report).findings.filter((finding) => finding.startsWith('Dependency policy:') || finding.startsWith('$.dependsOn'));
}

function cycleFindings(report: WorkItemValidationReport): string[] {
  return report.findings.filter((finding) => finding.includes('dependency cycle'));
}

function validatorExecutable(): string {
  if (process.env.SDLC_SCHEMA_VALIDATE) return process.env.SDLC_SCHEMA_VALIDATE;
  const local = '/home/michael/.cline/skills/sdlc/node_modules/.bin/schema-validate';
  return existsSync(local) ? local : 'schema-validate';
}

describe('work-item dependsOn validation', { timeout: 60_000 }, () => {
  it('validates the dependency fixture baseline without findings', async () => {
    const root = await createDependencyRepository();
    for (const workItemId of QUALIFIED) {
      const report = await validate(root, workItemId);
      expect(report.findings, workItemId).toEqual([]);
      expect(report.valid, workItemId).toBe(true);
    }
  });

  it('WI-0055-10000000_TC-EXISTING-RECORDS-UNCHANGED keeps a record without dependsOn valid with no dependency output', async () => {
    // SDLC-TEST-CASE: WI-0055-10000000_TC-EXISTING-RECORDS-UNCHANGED
    // The repository-wide before/after audit of every qualified work item is recorded in the WI-0055 implementation result.
    const root = await createDependencyRepository();
    const report = await validate(root);
    expect(report.valid).toBe(true);
    expect(report.findings).toEqual([]);
    expect(report.findings.some((finding) => finding.includes('dependsOn') || finding.startsWith('Dependency policy:'))).toBe(false);
    expect(dependencyReferences(report)).toEqual([]);
  });

  it('WI-0055-10000000_TC-VALID-DECLARATIONS accepts empty and populated dependsOn declarations', async () => {
    // SDLC-TEST-CASE: WI-0055-10000000_TC-VALID-DECLARATIONS
    const root = await createDependencyRepository();
    for (const dependsOn of [[], ['WI-0002', 'WI-0003']]) {
      await setDependsOn(root, 'WI-0001', dependsOn);
      const report = await validate(root);
      expect(report.findings, JSON.stringify(dependsOn)).toEqual([]);
      expect(report.valid).toBe(true);
      expect(workItemObject(report).schemaFindings).toEqual([]);
    }
  });

  it('WI-0055-10000000_TC-SCHEMA-REJECTIONS rejects malformed dependsOn declarations at the dependsOn location', async () => {
    // SDLC-TEST-CASE: WI-0055-10000000_TC-SCHEMA-REJECTIONS
    const root = await createDependencyRepository();
    const variants: ReadonlyArray<readonly [unknown, RegExp]> = [
      ['WI-0002', /\/dependsOn\b.*\btype\b|\btype\b.*\/dependsOn\b/su],
      [[42], /\/dependsOn\/0\b/u],
      [['wi-0002'], /\/dependsOn\/0\b/u],
      [['WI-'], /\/dependsOn\/0\b/u],
      [['WI-0002', 'WI-0002'], /\/dependsOn\b.*\buniqueItems\b|\buniqueItems\b.*\/dependsOn\b|\/dependsOn\b.*duplicate|duplicate.*\/dependsOn\b/isu],
    ];
    for (const [dependsOn, location] of variants) {
      await setDependsOn(root, 'WI-0001', dependsOn);
      const report = await validate(root);
      const schemaFindings = workItemObject(report).schemaFindings ?? [];
      expect(report.valid, JSON.stringify(dependsOn)).toBe(false);
      expect(schemaFindings.some((finding) => location.test(finding)), `${JSON.stringify(dependsOn)}\n${schemaFindings.join('\n')}`).toBe(true);
      // Before this change, any dependsOn was rejected only as an additional property.
      expect(schemaFindings.some((finding) => /additional/iu.test(finding) && finding.includes('dependsOn')), schemaFindings.join('\n')).toBe(false);
      // Malformed entries are left to the schema; they are not also resolved as dependency references.
      // Duplicated entries are well-formed identifiers, so each is still resolved at its own index.
      if (Array.isArray(dependsOn) && new Set(dependsOn).size !== dependsOn.length) {
        expect(dependencyReferences(report).map((reference) => reference.path)).toEqual(['$.dependsOn[0]', '$.dependsOn[1]']);
      } else {
        expect(dependencyReferences(report)).toEqual([]);
      }
    }
  });

  it('WI-0055-10000000_TC-RESOLVED-REFERENCES reports each dependency as a resolved work-item definition reference', async () => {
    // SDLC-TEST-CASE: WI-0055-10000000_TC-RESOLVED-REFERENCES
    const root = await createDependencyRepository();
    await setDependsOn(root, 'WI-0001', ['WI-0002', 'WI-0003']);
    const report = await validate(root);
    expect(report.valid, report.findings.join('\n')).toBe(true);
    const references = dependencyReferences(report);
    expect(references.map((reference) => [reference.path, reference.value])).toEqual([
      ['$.dependsOn[0]', 'WI-0002'],
      ['$.dependsOn[1]', 'WI-0003'],
    ]);
    for (const reference of references) {
      expect(reference).toEqual(expect.objectContaining({ category: 'target', syntaxValid: true, resolved: true }));
    }
  });

  it('WI-0055-10000000_TC-UNRESOLVED-TARGETS rejects dependencies on missing and request-only work items', async () => {
    // SDLC-TEST-CASE: WI-0055-10000000_TC-UNRESOLVED-TARGETS
    const root = await createDependencyRepository();
    for (const target of ['WI-0099', 'WI-0004']) {
      await setDependsOn(root, 'WI-0001', [target]);
      const report = await validate(root);
      expect(report.valid, target).toBe(false);
      const references = dependencyReferences(report);
      expect(references).toHaveLength(1);
      expect(references[0]).toEqual(expect.objectContaining({ path: '$.dependsOn[0]', value: target, category: 'target', resolved: false }));
      const findings = workItemObject(report).findings.filter((finding) => finding.startsWith('$.dependsOn[0]'));
      expect(findings).toHaveLength(1);
      expect(findings[0]).toContain(target);
      expect(workItemObject(report).valid).toBe(false);
    }
  });

  it('WI-0055-10000000_TC-SELF-DEPENDENCY rejects a work item that depends on itself', async () => {
    // SDLC-TEST-CASE: WI-0055-10000000_TC-SELF-DEPENDENCY
    const root = await createDependencyRepository();
    await setDependsOn(root, 'WI-0001', ['WI-0001']);
    const report = await validate(root);
    expect(report.valid).toBe(false);
    const findings = dependencyFindings(report);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatch(/^Dependency policy: .*WI-0001 declares a dependency on itself/u);
    expect(cycleFindings(report)).toEqual([]);
    expect(report.findings).toEqual(findings);
    // The self entry still resolves, so it is listed as a resolved target reference.
    expect(dependencyReferences(report)).toEqual([expect.objectContaining({ path: '$.dependsOn[0]', value: 'WI-0001', category: 'target', resolved: true })]);
  });

  it('WI-0055-10000000_TC-DIRECT-CYCLES reports two-item and three-item cycles with their paths', async () => {
    // SDLC-TEST-CASE: WI-0055-10000000_TC-DIRECT-CYCLES
    const root = await createDependencyRepository();
    await setDependsOn(root, 'WI-0001', ['WI-0002']);
    await setDependsOn(root, 'WI-0002', ['WI-0001']);
    let report = await validate(root);
    expect(report.valid).toBe(false);
    expect(cycleFindings(report)).toEqual(['Dependency policy: dependency cycle WI-0001 -> WI-0002 -> WI-0001.']);
    expect(report.findings).toEqual(cycleFindings(report));

    await setDependsOn(root, 'WI-0002', ['WI-0003']);
    await setDependsOn(root, 'WI-0003', ['WI-0001']);
    report = await validate(root);
    expect(report.valid).toBe(false);
    expect(cycleFindings(report)).toEqual(['Dependency policy: dependency cycle WI-0001 -> WI-0002 -> WI-0003 -> WI-0001.']);
    expect(report.findings).toEqual(cycleFindings(report));
  });

  it('WI-0055-10000000_TC-REACHABLE-CYCLE reports a reachable cycle that excludes the validated work item', async () => {
    // SDLC-TEST-CASE: WI-0055-10000000_TC-REACHABLE-CYCLE
    const root = await createDependencyRepository();
    await setDependsOn(root, 'WI-0001', ['WI-0002']);
    await setDependsOn(root, 'WI-0002', ['WI-0003']);
    await setDependsOn(root, 'WI-0003', ['WI-0002']);
    const report = await validate(root);
    expect(report.valid).toBe(false);
    expect(cycleFindings(report)).toEqual(['Dependency policy: dependency cycle WI-0002 -> WI-0003 -> WI-0002.']);
    expect(report.findings).toEqual(cycleFindings(report));
  });

  it('WI-0055-10000000_TC-ACYCLIC-GRAPHS accepts diamond and chain graphs and reports an unreadable shared dependency once', async () => {
    // SDLC-TEST-CASE: WI-0055-10000000_TC-ACYCLIC-GRAPHS
    const root = await createDependencyRepository();
    await setDependsOn(root, 'WI-0001', ['WI-0002', 'WI-0003']);
    await setDependsOn(root, 'WI-0002', ['WI-0005']);
    await setDependsOn(root, 'WI-0003', ['WI-0005']);
    let report = await validate(root);
    expect(report.findings).toEqual([]);
    expect(report.valid).toBe(true);

    await setDependsOn(root, 'WI-0001', ['WI-0002']);
    await setDependsOn(root, 'WI-0002', ['WI-0003']);
    await setDependsOn(root, 'WI-0003', undefined);
    report = await validate(root);
    expect(report.findings).toEqual([]);
    expect(report.valid).toBe(true);

    await setDependsOn(root, 'WI-0001', ['WI-0002', 'WI-0003']);
    await setDependsOn(root, 'WI-0002', ['WI-0005']);
    await setDependsOn(root, 'WI-0003', ['WI-0005']);
    await writeFile(join(root, '.docs', 'work-items', 'WI-0005', 'work-item.json'), '{ not json');
    report = await validate(root);
    expect(report.valid).toBe(false);
    expect(cycleFindings(report)).toEqual([]);
    const unreadable = report.findings.filter((finding) => finding.includes('WI-0005'));
    expect(unreadable, report.findings.join('\n')).toHaveLength(1);
    expect(unreadable[0]).toMatch(/^Dependency policy: WI-0005, required by WI-0002, cannot be read/u);
    expect(report.findings).toEqual(unreadable);
  });

  it('WI-0055-10000000_TC-SKILL-GUIDANCE documents work-item dependsOn in the SKILL.md dependency section', async () => {
    // SDLC-TEST-CASE: WI-0055-10000000_TC-SKILL-GUIDANCE
    // The strategy classifies this case as inspection; this check only guards that the four points stay present.
    const skill = await readFile(join(packageRoot, 'SKILL.md'), 'utf8');
    const section = skill.slice(skill.indexOf('### Dependencies, references, and ordering'), skill.indexOf('## 6. Task processing'));
    expect(section).toContain('optional root\n`dependsOn` array of its work-item/v3 `work-item.json`');
    expect(section).toMatch(/never infer one from work-item identifiers/u);
    expect(section).toContain('`$.dependsOn[<index>]`');
    expect(section).toContain('self-dependency finding');
    expect(section).toMatch(/a dependency cycle reachable from it is a `Dependency policy:`\n\s*finding with the ordered cycle path/u);
    expect(section).toMatch(/does not yet compute an order across\nwork items/u);
  });

  it('WI-0055-10000000_TC-OUTPUT-SCHEMA keeps validation reports conformant with sdlc-work-item-validation/v2', async () => {
    // SDLC-TEST-CASE: WI-0055-10000000_TC-OUTPUT-SCHEMA
    const root = await createDependencyRepository();
    const reports: Array<readonly [string, WorkItemValidationReport]> = [];
    reports.push(['without-depends-on', await validate(root)]);
    await setDependsOn(root, 'WI-0001', ['WI-0002', 'WI-0003']);
    reports.push(['resolvable', await validate(root)]);
    await setDependsOn(root, 'WI-0002', ['WI-0001']);
    reports.push(['cycle', await validate(root)]);
    expect(reports[1]![1].references?.some((reference) => reference.path === '$.dependsOn[0]')).toBe(true);
    expect(cycleFindings(reports[2]![1])).toHaveLength(1);

    const schemaRoot = join(packageRoot, 'schemas');
    const schemaPath = join(schemaRoot, 'sdlc-work-item-validation', 'v2', 'sdlc-work-item-validation.schema.json');
    for (const [name, report] of reports) {
      const documentPath = join(root, `${name}.report.json`);
      await writeFile(documentPath, JSON.stringify(report));
      const environment = { ...process.env, HOME: join(root, '.schema-validate-home') };
      delete environment.SDLC_CONFIG;
      await expect(
        execFileAsync(validatorExecutable(), ['--root', schemaRoot, '--schema', schemaPath, '--document', documentPath], { encoding: 'utf8', env: environment }),
        name,
      ).resolves.toBeDefined();
    }
  });
});

/** Set or remove `priority` on a fixture work-item record. */
async function setPriority(root: string, workItemId: string, priority: unknown): Promise<void> {
  const path = join(root, '.docs', 'work-items', workItemId, 'work-item.json');
  const record = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
  if (priority === undefined) delete record.priority;
  else record.priority = priority;
  await writeFile(path, `${JSON.stringify(record, null, 2)}\n`);
}

describe('work-item priority validation', { timeout: 60_000 }, () => {
  // SDLC-TEST-CASE: WI-0072-10000000_TC-WORK-ITEM-PRIORITY
  it('WI-0072-10000000_TC-WORK-ITEM-PRIORITY accepts the five priorities or none and rejects other values at priority', async () => {
    const root = await createDependencyRepository();
    for (const priority of ['urgent', 'high', 'medium', 'low', 'nit', undefined]) {
      await setPriority(root, 'WI-0001', priority);
      const report = await validate(root);
      const label = String(priority);
      expect(report.findings, label).toEqual([]);
      expect(report.valid, label).toBe(true);
      expect(workItemObject(report).schemaFindings ?? [], label).toEqual([]);
    }
    for (const priority of ['Medium', 'critical', 1]) {
      await setPriority(root, 'WI-0001', priority);
      const report = await validate(root);
      const schemaFindings = workItemObject(report).schemaFindings ?? [];
      const label = `${JSON.stringify(priority)}\n${schemaFindings.join('\n')}`;
      expect(report.valid, label).toBe(false);
      expect(schemaFindings.some((finding) => /\/priority\b/u.test(finding)), label).toBe(true);
      // Before this change, any priority was rejected only as an additional property.
      expect(schemaFindings.some((finding) => /additional/iu.test(finding) && finding.includes('priority')), label).toBe(false);
    }
  });
});

const WORK_ITEM_V3 = 'https://schemas.handschuh.dev/sdlc/work-item/v3';
const WORK_ITEM_V4 = 'https://schemas.handschuh.dev/sdlc/work-item/v4';
const FIXTURE_BASELINE = 'e6abe3263142785c1a0417f8216ff1fbb6dadeb9';

/** Set a fixture work-item record's schema, and set or remove its root `baseline` (the stored fixture carries one). */
async function setSchemaAndBaseline(root: string, workItemId: string, schema: string, baseline: string | undefined): Promise<void> {
  const path = join(root, '.docs', 'work-items', workItemId, 'work-item.json');
  const record = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
  record.schema = schema;
  if (baseline === undefined) delete record.baseline;
  else record.baseline = baseline;
  await writeFile(path, `${JSON.stringify(record, null, 2)}\n`);
}

function branchPolicyFindings(report: WorkItemValidationReport): string[] {
  return workItemObject(report).findings.filter((finding) => finding.startsWith('Branch policy:'));
}

/** Collapse runs of whitespace, so assertions on SKILL.md prose do not depend on line wrapping. */
function flat(text: string): string {
  return text.replace(/\s+/gu, ' ');
}

describe('work-item v4 schema', { timeout: 60_000 }, () => {
  // SDLC-TEST-CASE: WI-0085-10000000_TC-V4-REJECTS-BASELINE
  it('WI-0085-10000000_TC-V4-REJECTS-BASELINE rejects a work-item v4 record with baseline and accepts the same record without it', async () => {
    const root = await createDependencyRepository();
    await setSchemaAndBaseline(root, 'WI-0001', WORK_ITEM_V4, undefined);
    let report = await validate(root);
    expect(report.findings).toEqual([]);
    expect(report.valid).toBe(true);
    expect(workItemObject(report).schemaFindings ?? []).toEqual([]);

    await setSchemaAndBaseline(root, 'WI-0001', WORK_ITEM_V4, FIXTURE_BASELINE);
    report = await validate(root);
    const object = workItemObject(report);
    const schemaFindings = object.schemaFindings ?? [];
    const label = object.findings.join('\n');
    expect(report.valid, label).toBe(false);
    expect(object.valid, label).toBe(false);
    // The only work-item.json finding is the schema finding; no reference, branch, version, or dependency finding.
    expect(object.findings, label).toHaveLength(1);
    expect(schemaFindings, label).toHaveLength(1);
    expect(object.findings[0]!.startsWith(schemaFindings[0]!), label).toBe(true);
    expect(report.findings).toEqual(object.findings);
    // The schema finding holds exactly one validator error, the root additional-property error.
    const errors = schemaFindings[0]!.split('\n').filter((line) => /^\s+\S*\s+\[[A-Za-z]+\]/u.test(line));
    expect(errors, label).toHaveLength(1);
    expect(errors[0], label).toMatch(/^\s+\$\s+\[additionalProperties\]/u);
  });

  // SDLC-TEST-CASE: WI-0085-10000000_TC-V4-CONTRACT
  it('WI-0085-10000000_TC-V4-CONTRACT keeps every work-item v3 property except baseline in the work-item v4 schema', async () => {
    type Schema = { $id: string; additionalProperties: unknown; required: string[]; properties: Record<string, any>; examples?: Array<Record<string, unknown>> };
    const v3 = JSON.parse(await readFile(join(packageRoot, 'schemas', 'work-item', 'v3', 'work-item.schema.json'), 'utf8')) as Schema;
    const v4 = JSON.parse(await readFile(join(packageRoot, 'schemas', 'work-item', 'v4', 'work-item.schema.json'), 'utf8')) as Schema;
    expect(v4.$id).toBe(WORK_ITEM_V4);
    expect(v4.properties.schema.const).toBe(WORK_ITEM_V4);
    expect(Object.hasOwn(v3.properties, 'baseline')).toBe(true);
    expect(Object.hasOwn(v4.properties, 'baseline')).toBe(false);
    // Compared from v3 to v4 only: a property added to v4 alone later does not fail this test.
    for (const [name, definition] of Object.entries(v3.properties)) {
      if (name === 'schema' || name === 'baseline') continue;
      // WI-0142 changes v4 `dependsOn` only: v4 also accepts global work-item references; v3 keeps bare IDs.
      if (name === 'dependsOn') continue;
      // WI-0259 adds `amends` to v4 requirements only; the rest of the requirements definition is v3's.
      if (name === 'requirements') {
        const withoutAmends = structuredClone(v4.properties[name]);
        delete withoutAmends.properties.items.items.properties.amends;
        expect(withoutAmends, name).toEqual(definition);
        continue;
      }
      expect(v4.properties[name], name).toEqual(definition);
    }
    for (const name of v3.required) expect(v4.required, name).toContain(name);
    expect(v4.additionalProperties).toBe(false);
    expect(v4.examples?.length ?? 0).toBeGreaterThan(0);
    for (const example of v4.examples ?? []) {
      expect(Object.hasOwn(example, 'baseline')).toBe(false);
      expect(await validateAgainstSchema('work-item/v4/work-item.schema.json', example, packageRoot)).toEqual([]);
    }
  });

  // SDLC-TEST-CASE: WI-0085-10000000_TC-V4-BRANCH-POLICY
  it('WI-0085-10000000_TC-V4-BRANCH-POLICY reports a work-item v4 record on a foreign branch with the work-item v3 branch findings', async () => {
    const root = await createDependencyRepository();
    await git(root, ['switch', '--quiet', '--create', 'unrelated-branch']);
    await setSchemaAndBaseline(root, 'WI-0001', WORK_ITEM_V4, undefined);
    const v4Report = await validate(root);
    await setSchemaAndBaseline(root, 'WI-0001', WORK_ITEM_V3, undefined);
    const v3Report = await validate(root);

    const v3Findings = branchPolicyFindings(v3Report);
    expect(v3Findings.length).toBeGreaterThan(0);
    expect(v3Report.valid).toBe(false);
    expect(v4Report.valid, workItemObject(v4Report).findings.join('\n')).toBe(false);
    expect(workItemObject(v4Report).valid).toBe(false);
    expect(branchPolicyFindings(v4Report)).toEqual(v3Findings);
    expect(workItemObject(v4Report).schemaFindings ?? []).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0085-10000000_TC-SKILL-GUIDANCE
  it('WI-0085-10000000_TC-SKILL-GUIDANCE names work-item v4 in SKILL.md and says where baseline remains', async () => {
    const skill = await readFile(join(packageRoot, 'SKILL.md'), 'utf8');
    const section32 = flat(skill.slice(skill.indexOf('### 3.2 Qualify'), skill.indexOf('### 3.3 Validate')));
    const section33 = skill.slice(skill.indexOf('### 3.3 Validate'), skill.indexOf('## 4. Branch-safe'));
    const planning = flat(section33.slice(section33.indexOf('Planning is proportional to the request.')).split(/\n\s*\n/u)[0]!);
    expect(section32).toMatch(/A new work item uses: ```text https:\/\/schemas\.handschuh\.dev\/sdlc\/work-item\/v4 ```/u);
    expect(section32).toMatch(/v2 and v3 records are historical contracts/u);
    expect(section33).toMatch(/--schema schemas\/work-item\/v4\/work-item\.schema\.json/u);
    expect(section33).not.toContain('schemas/work-item/v3/work-item.schema.json');
    expect(planning).toContain('work-item/v4 has no `baseline` field');
    expect(planning).toMatch(/v2 and v3 records keep theirs/u);
    expect(skill).not.toContain('WI-0085 removes');
  });

  // SDLC-TEST-CASE: WI-0143-10000000_TC-WORK-ITEM-STATUS-SCHEMA
  it('WI-0143-10000000_TC-WORK-ITEM-STATUS-SCHEMA accepts withdrawn as a work-item status in v3 and v4 with the same status definition', async () => {
    type Schema = { properties: { status: { enum: string[]; oneOf: Array<{ const: string }>; examples: string[] } } };
    const v3 = JSON.parse(await readFile(join(packageRoot, 'schemas', 'work-item', 'v3', 'work-item.schema.json'), 'utf8')) as Schema;
    const v4 = JSON.parse(await readFile(join(packageRoot, 'schemas', 'work-item', 'v4', 'work-item.schema.json'), 'utf8')) as Schema;
    expect(v4.properties.status).toEqual(v3.properties.status);
    expect(v3.properties.status.enum).toContain('withdrawn');
    expect(v3.properties.status.oneOf.map((entry) => entry.const)).toContain('withdrawn');
    expect(v3.properties.status.examples).toContain('withdrawn');

    const template = JSON.parse(await readFile(join(storedWorkItemFixtures, 'WI-0055', 'work-item.json'), 'utf8')) as Record<string, unknown>;
    const previous = ['planned', 'accepted', 'active', 'blocked', 'implemented', 'implemented-unproven', 'complete', 'deferred'];
    for (const status of [...previous, 'withdrawn']) {
      const v3Record = { ...structuredClone(template), schema: WORK_ITEM_V3, status };
      expect(await validateAgainstSchema('work-item/v3/work-item.schema.json', v3Record, packageRoot), `v3 ${status}`).toEqual([]);
      const v4Record: Record<string, unknown> = { ...structuredClone(template), schema: WORK_ITEM_V4, status };
      delete v4Record.baseline;
      expect(await validateAgainstSchema('work-item/v4/work-item.schema.json', v4Record, packageRoot), `v4 ${status}`).toEqual([]);
    }
  });

  // SDLC-TEST-CASE: WI-0135-10000000_TC-STATUS-SCHEMA
  it('WI-0135-10000000_TC-STATUS-SCHEMA accepts abandoned in the work-item v3 and v4 schemas with one shared status definition', async () => {
    type StatusDefinition = { enum: string[]; examples: string[]; oneOf: Array<{ const: string; description?: string }> };
    const readSchema = async (version: string) => JSON.parse(await readFile(join(packageRoot, 'schemas', 'work-item', version, 'work-item.schema.json'), 'utf8')) as {
      properties: { status: StatusDefinition };
    };
    const v3Status = (await readSchema('v3')).properties.status;
    const v4Status = (await readSchema('v4')).properties.status;
    expect(v4Status).toEqual(v3Status);
    expect(v3Status.enum).toContain('abandoned');
    expect(v3Status.examples).toContain('abandoned');
    const entry = v3Status.oneOf.find((candidate) => candidate.const === 'abandoned');
    expect(entry?.description?.trim().length ?? 0).toBeGreaterThan(0);

    const v3Record = JSON.parse(await readFile(join(storedWorkItemFixtures, 'WI-0055', 'work-item.json'), 'utf8')) as Record<string, unknown>;
    const v4Record = structuredClone(v3Record);
    v4Record.schema = WORK_ITEM_V4;
    delete v4Record.baseline;
    for (const [schemaPath, record] of [['work-item/v3/work-item.schema.json', v3Record], ['work-item/v4/work-item.schema.json', v4Record]] as const) {
      await expect(validateAgainstSchema(schemaPath, { ...record, status: 'active' }, packageRoot), schemaPath).resolves.toEqual([]);
      await expect(validateAgainstSchema(schemaPath, { ...record, status: 'abandoned' }, packageRoot), schemaPath).resolves.toEqual([]);
      expect((await validateAgainstSchema(schemaPath, { ...record, status: 'abandon' }, packageRoot)).length, schemaPath).toBeGreaterThan(0);
    }
  });
});

/** A repository ID that is never the fixture repository's own. */
const OTHER_REPOSITORY = 'example.invalid/other/repository';

/** The global work-item reference form of reference/v1; `selector` defaults to the same work item. */
function globalWorkItemReference(repositoryId: string, workItemId: string, selector = workItemId): string {
  return `sdlc://repo/${encodeURIComponent(repositoryId)}/${workItemId}#work-item.json%23work-item/${selector}`;
}

/** Switch WI-0001 of a fixture repository to work-item v4 (without baseline) and return the repository ID validation uses. */
async function v4Repository(): Promise<{ readonly root: string; readonly current: string }> {
  const root = await createDependencyRepository();
  await setSchemaAndBaseline(root, 'WI-0001', WORK_ITEM_V4, undefined);
  return { root, current: await repositoryIdentifier(root) };
}

/** Collect every value of `key` anywhere below a schema node. */
function collectKeyword(node: unknown, key: string): unknown[] {
  if (Array.isArray(node)) return node.flatMap((child) => collectKeyword(child, key));
  if (!node || typeof node !== 'object') return [];
  return Object.entries(node).flatMap(([name, child]) => [...(name === key ? [child] : []), ...collectKeyword(child, key)]);
}

describe('work-item v4 global dependsOn entries', { timeout: 60_000 }, () => {
  // SDLC-TEST-CASE: WI-0142-10000000_TC-GLOBAL-FORMS-ACCEPTED
  it('WI-0142-10000000_TC-GLOBAL-FORMS-ACCEPTED accepts a bare ID and global work-item references to the current and another repository', async () => {
    const { root, current } = await v4Repository();
    await setDependsOn(root, 'WI-0001', ['WI-0002', globalWorkItemReference(current, 'WI-0003'), globalWorkItemReference(OTHER_REPOSITORY, 'WI-0002')]);
    const report = await validate(root);
    const object = workItemObject(report);
    const label = object.findings.join('\n');
    expect(object.schemaFindings ?? [], label).toEqual([]);
    expect(object.findings.filter((finding) => finding.startsWith('$.dependsOn')), label).toEqual([]);
    expect(report.valid, label).toBe(true);
  });

  // SDLC-TEST-CASE: WI-0142-10000000_TC-OTHER-GLOBAL-FORMS-REJECTED
  it('WI-0142-10000000_TC-OTHER-GLOBAL-FORMS-REJECTED rejects every other global reference form at its dependsOn location', async () => {
    const { root, current } = await v4Repository();
    const repository = encodeURIComponent(current);
    const forms = [
      `sdlc://repo/${repository}/WI-0002-10000000#objective/O-001`,
      `sdlc://repo/${repository}/WI-0002#steps/WI-0002-10000000-implementation.yaml%23result/R-001`,
      `sdlc://repo/${repository}/WI-0002#work-item.json%23requirement/WI-0002_REQ_001`,
      globalWorkItemReference(current, 'WI-0002', 'WI-0003'),
    ];
    for (const form of forms) {
      await setDependsOn(root, 'WI-0001', ['WI-0003', form]);
      const report = await validate(root);
      const object = workItemObject(report);
      const label = `${form}\n${object.findings.join('\n')}`;
      expect(report.valid, label).toBe(false);
      const atEntry = (object.schemaFindings ?? []).some((finding) => /\/dependsOn\/1\b/u.test(finding))
        || object.findings.some((finding) => finding.startsWith('$.dependsOn[1]'));
      expect(atEntry, label).toBe(true);
    }
  });

  // SDLC-TEST-CASE: WI-0142-10000000_TC-SCHEMA-REFERENCES-DEFINITION
  it('WI-0142-10000000_TC-SCHEMA-REFERENCES-DEFINITION references the reference v1 definition in the v4 dependsOn item instead of copying its pattern', async () => {
    const v4 = JSON.parse(await readFile(join(packageRoot, 'schemas', 'work-item', 'v4', 'work-item.schema.json'), 'utf8')) as { properties: { dependsOn: { items: unknown } } };
    const reference = JSON.parse(await readFile(join(packageRoot, 'schemas', 'common', 'v1', 'sdlc-reference.schema.json'), 'utf8')) as { $id: string; oneOf: Array<{ pattern: string }> };
    expect(reference.$id).toBe('https://schemas.handschuh.dev/sdlc/reference/v1');
    const items = v4.properties.dependsOn.items;
    const references = collectKeyword(items, '$ref');
    expect(references.some((target) => target === reference.$id || (typeof target === 'string' && target.endsWith('common/v1/sdlc-reference.schema.json'))), JSON.stringify(references)).toBe(true);
    const referencePatterns = reference.oneOf.map((branch) => branch.pattern);
    expect(referencePatterns).toHaveLength(2);
    for (const pattern of collectKeyword(items, 'pattern')) expect(referencePatterns).not.toContain(pattern);
  });

  // SDLC-TEST-CASE: WI-0142-10000000_TC-TRAVERSAL-INVALID-ENTRY
  it('WI-0142-10000000_TC-TRAVERSAL-INVALID-ENTRY reports an invalid entry of a traversed dependency record instead of dropping it', async () => {
    const root = await createDependencyRepository();
    await setDependsOn(root, 'WI-0001', ['WI-0002']);
    await setDependsOn(root, 'WI-0002', ['not-a-work-item']);
    const report = await validate(root);
    const label = report.findings.join('\n');
    expect(report.valid, label).toBe(false);
    expect(report.findings.some((finding) => finding.startsWith('Dependency policy:') && finding.includes('WI-0002') && finding.includes('not-a-work-item')), label).toBe(true);
  });

  // SDLC-TEST-CASE: WI-0142-10000000_TC-UNDECODABLE-ROOT-ENTRY
  it('WI-0142-10000000_TC-UNDECODABLE-ROOT-ENTRY reports a schema-accepted root entry whose repository segment does not decode, and a schema-rejected entry only once', async () => {
    const { root } = await v4Repository();
    const undecodable = 'sdlc://repo/%C3/WI-0003#work-item.json%23work-item/WI-0003';
    await setDependsOn(root, 'WI-0001', ['WI-0002', undecodable]);
    let report = await validate(root);
    let object = workItemObject(report);
    let label = object.findings.join('\n');
    expect(report.valid, label).toBe(false);
    expect((object.schemaFindings ?? []).filter((finding) => /\/dependsOn\/1\b/u.test(finding)), label).toEqual([]);
    expect(object.findings.filter((finding) => finding.startsWith('Dependency policy: $.dependsOn[1]') && finding.includes(undecodable)), label).toHaveLength(1);

    await setDependsOn(root, 'WI-0001', ['WI-0002', 'not-a-work-item']);
    report = await validate(root);
    object = workItemObject(report);
    label = object.findings.join('\n');
    expect(report.valid, label).toBe(false);
    expect((object.schemaFindings ?? []).some((finding) => /\/dependsOn\/1\b/u.test(finding)), label).toBe(true);
    expect(object.findings.filter((finding) => finding.startsWith('Dependency policy: $.dependsOn[1]')), label).toEqual([]);

    await setSchemaAndBaseline(root, 'WI-0001', WORK_ITEM_V3, FIXTURE_BASELINE);
    await setDependsOn(root, 'WI-0001', ['WI-0002', undecodable]);
    report = await validate(root);
    object = workItemObject(report);
    label = object.findings.join('\n');
    expect(report.valid, label).toBe(false);
    expect((object.schemaFindings ?? []).some((finding) => /\/dependsOn\/1\b/u.test(finding)), label).toBe(true);
    expect(object.findings.filter((finding) => finding.startsWith('Dependency policy: $.dependsOn[1]')), label).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0142-10000000_TC-IDENTITY-DUPLICATES
  it('WI-0142-10000000_TC-IDENTITY-DUPLICATES detects duplicate dependencies by repository and work-item identity', async () => {
    const { root, current } = await v4Repository();
    const other = globalWorkItemReference(OTHER_REPOSITORY, 'WI-0002');
    const duplicatePairs = [
      ['WI-0002', globalWorkItemReference(current, 'WI-0002')],
      [other, other.replace(/%2F/gu, '%2f')],
    ];
    for (const dependsOn of duplicatePairs) {
      expect(dependsOn[0]).not.toBe(dependsOn[1]);
      await setDependsOn(root, 'WI-0001', dependsOn);
      const report = await validate(root);
      const label = `${JSON.stringify(dependsOn)}\n${report.findings.join('\n')}`;
      expect(report.valid, label).toBe(false);
      const duplicates = dependencyFindings(report).filter((finding) => finding.startsWith('Dependency policy:') && finding.includes('$.dependsOn[1]') && finding.includes('duplicates $.dependsOn[0]'));
      expect(duplicates, label).toHaveLength(1);
    }
    await setDependsOn(root, 'WI-0001', ['WI-0002', other]);
    const report = await validate(root);
    const label = report.findings.join('\n');
    expect(report.findings.filter((finding) => /duplicate/iu.test(finding)), label).toEqual([]);
    expect(report.valid, label).toBe(true);
  });

  // SDLC-TEST-CASE: WI-0142-10000000_TC-IDENTITY-SELF-AND-CYCLE
  it('WI-0142-10000000_TC-IDENTITY-SELF-AND-CYCLE detects self dependencies and cycles through global references to the current repository', async () => {
    const { root, current } = await v4Repository();
    await setDependsOn(root, 'WI-0001', [globalWorkItemReference(current, 'WI-0001')]);
    let report = await validate(root);
    expect(report.valid).toBe(false);
    expect(dependencyFindings(report).filter((finding) => /^Dependency policy: .*WI-0001 declares a dependency on itself/u.test(finding)), report.findings.join('\n')).toHaveLength(1);
    expect(cycleFindings(report)).toEqual([]);

    await setDependsOn(root, 'WI-0001', [globalWorkItemReference(OTHER_REPOSITORY, 'WI-0001')]);
    report = await validate(root);
    expect(report.findings.filter((finding) => finding.includes('on itself')), report.findings.join('\n')).toEqual([]);
    expect(report.valid, report.findings.join('\n')).toBe(true);

    await setDependsOn(root, 'WI-0001', [globalWorkItemReference(current, 'WI-0002')]);
    await setDependsOn(root, 'WI-0002', ['WI-0001']);
    report = await validate(root);
    expect(report.valid).toBe(false);
    expect(cycleFindings(report)).toEqual(['Dependency policy: dependency cycle WI-0001 -> WI-0002 -> WI-0001.']);
  });

  // SDLC-TEST-CASE: WI-0142-10000000_TC-CURRENT-REPOSITORY-RESOLUTION
  it('WI-0142-10000000_TC-CURRENT-REPOSITORY-RESOLUTION resolves a global reference to the current repository as its bare ID', async () => {
    const { root, current } = await v4Repository();
    const expected = { 'WI-0002': true, 'WI-0004': false, 'WI-0099': false } as const;
    for (const [target, resolvable] of Object.entries(expected)) {
      const outcomes = [];
      for (const entry of [target, globalWorkItemReference(current, target)]) {
        await setDependsOn(root, 'WI-0001', [entry]);
        const report = await validate(root);
        const references = dependencyReferences(report);
        expect(references, entry).toHaveLength(1);
        expect(references[0]!.path, entry).toBe('$.dependsOn[0]');
        expect(references[0]!.value, entry).toBe(entry);
        outcomes.push({ category: references[0]!.category, resolved: references[0]!.resolved, valid: report.valid });
      }
      expect(outcomes[1], target).toEqual(outcomes[0]);
      expect(outcomes[0], target).toEqual(resolvable
        ? { category: 'target', resolved: true, valid: true }
        : { category: 'target', resolved: false, valid: false });
    }
  });

  // SDLC-TEST-CASE: WI-0142-10000000_TC-FOREIGN-PENDING
  it('WI-0142-10000000_TC-FOREIGN-PENDING reports a global reference to another repository as one pending reference that does not fail validation', async () => {
    const { root } = await v4Repository();
    const entry = globalWorkItemReference(OTHER_REPOSITORY, 'WI-0140');
    await setDependsOn(root, 'WI-0001', ['WI-0002', entry]);
    const report = await validate(root);
    expect(report.valid, report.findings.join('\n')).toBe(true);
    const pending = dependencyReferences(report).filter((reference) => reference.path === '$.dependsOn[1]');
    expect(pending).toHaveLength(1);
    expect(pending[0]).toEqual(expect.objectContaining({ value: entry, category: 'pending', resolved: false }));
    expect(pending[0]!.reason).toContain(OTHER_REPOSITORY);
    expect(pending[0]!.reason).toContain('WI-0140');
    expect(report.pendingReferenceCount ?? 0).toBeGreaterThanOrEqual(1);

    const schemaRoot = join(packageRoot, 'schemas');
    const schemaPath = join(schemaRoot, 'sdlc-work-item-validation', 'v2', 'sdlc-work-item-validation.schema.json');
    const documentPath = join(root, 'foreign-pending.report.json');
    await writeFile(documentPath, JSON.stringify(report));
    const environment = { ...process.env, HOME: join(root, '.schema-validate-home') };
    delete environment.SDLC_CONFIG;
    await expect(execFileAsync(validatorExecutable(), ['--root', schemaRoot, '--schema', schemaPath, '--document', documentPath], { encoding: 'utf8', env: environment })).resolves.toBeDefined();
  });

  // SDLC-TEST-CASE: WI-0142-10000000_TC-SKILL-GUIDANCE
  it('WI-0142-10000000_TC-SKILL-GUIDANCE documents global dependsOn entries in the SKILL.md dependency section', async () => {
    const skill = await readFile(join(packageRoot, 'SKILL.md'), 'utf8');
    const section = flat(skill.slice(skill.indexOf('### Dependencies, references, and ordering'), skill.indexOf('## 6. Task processing')));
    expect(section).toContain('sdlc://repo/<repository-id>/<WI>#work-item.json%23work-item/<WI>');
    expect(section).toContain('A bare ID names a work item of the current repository');
    expect(section).toContain('identity is the pair (repository ID, work-item ID)');
    expect(section).toContain('a global reference to the current repository duplicates the bare ID of the same work item');
    expect(section).toContain('resolves exactly as its bare ID');
    expect(section).toMatch(/another repository's work item is reported as a `pending` reference/u);
    expect(section).toMatch(/`work-item next` does not select a work item whose `dependsOn` holds an entry it cannot evaluate[^.]*`findings`/u);
  });

  // SDLC-TEST-CASE: WI-0142-10000000_TC-V3-UNCHANGED
  it('WI-0142-10000000_TC-V3-UNCHANGED still rejects a global reference in a work-item v3 dependsOn', async () => {
    const root = await createDependencyRepository();
    await setDependsOn(root, 'WI-0001', [globalWorkItemReference(await repositoryIdentifier(root), 'WI-0002')]);
    const report = await validate(root);
    const object = workItemObject(report);
    const label = object.findings.join('\n');
    expect(report.valid, label).toBe(false);
    const atEntry = (object.schemaFindings ?? []).some((finding) => /\/dependsOn\/0\b/u.test(finding))
      || object.findings.some((finding) => finding.startsWith('$.dependsOn[0]'));
    expect(atEntry, label).toBe(true);
  });
});

/** Stage every change of a fixture repository and commit it on the checked-out branch. */
async function commitAll(root: string, message: string): Promise<void> {
  await git(root, ['add', '--all', '--', '.']);
  await git(root, ['commit', '--quiet', '-m', message]);
}

/** Set `dependsOn` of a fixture record and commit it, so the change is on the checked-out branch, not only in the working tree. */
async function commitDependsOn(root: string, workItemId: string, dependsOn: unknown): Promise<void> {
  await setDependsOn(root, workItemId, dependsOn);
  await commitAll(root, `dependsOn of ${workItemId}`);
}

/** FIX-DEPENDENCY-REPO, used as the other repository B: its root and the repository ID validation derives for it. */
async function foreignRepository(): Promise<{ readonly root: string; readonly id: string }> {
  const root = await createDependencyRepository();
  return { root, id: await repositoryIdentifier(root) };
}

/** A registry that names each given checkout under its directory name, as scripts/install.mjs registers it. */
function registryOf(...roots: readonly string[]): Record<string, string> {
  return Object.fromEntries(roots.map((root) => [basename(root), root]));
}

/** Validate WI-0001 in-process with the registry a caller of validateWorkItem passes. */
async function validateWithRegistry(root: string, repositories: Readonly<Record<string, string>>): Promise<WorkItemValidationReport> {
  return validateWorkItem(root, 'WI-0001', undefined, packageRoot, { repositories });
}

interface CliRun {
  readonly code: number;
  readonly stdout: string;
}

/**
 * FIX-REGISTRY-HOME: run the CLI through main() in `cwd` with a temporary HOME and XDG_CONFIG_HOME and SDLC_CONFIG
 * unset; `repositories` is written to that HOME's `.sdlc/config.json`, and `null` leaves the HOME without one.
 */
async function runCli(cwd: string, args: readonly string[], repositories: Readonly<Record<string, string>> | null): Promise<CliRun> {
  const home = await mkdtemp(join(tmpdir(), 'sdlc-work-item-dependencies-home-'));
  temporaryDirectories.push(home);
  if (repositories !== null) {
    await mkdir(join(home, '.sdlc'), { recursive: true });
    await writeFile(join(home, '.sdlc', 'config.json'), `${JSON.stringify({ schema: 'https://schemas.handschuh.dev/sdlc/config/v1', repositories }, null, 2)}\n`);
  }
  const stdout: string[] = [];
  const saved = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, SDLC_CONFIG: process.env.SDLC_CONFIG };
  const log = vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => { stdout.push(values.join(' ')); });
  const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const originalCwd = process.cwd();
  try {
    process.env.HOME = home;
    process.env.XDG_CONFIG_HOME = home;
    delete process.env.SDLC_CONFIG;
    process.chdir(cwd);
    const code = await main(args);
    return { code, stdout: stdout.join('\n') };
  } finally {
    process.chdir(originalCwd);
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    log.mockRestore();
    error.mockRestore();
  }
}

/** Run `work-item validate --work-item WI-0001 --json` through main() and parse its report. */
async function validateThroughCli(root: string, repositories: Readonly<Record<string, string>> | null): Promise<{ readonly code: number; readonly report: WorkItemValidationReport }> {
  const result = await runCli(root, ['work-item', 'validate', '--work-item', 'WI-0001', '--json'], repositories);
  return { code: result.code, report: JSON.parse(result.stdout) as WorkItemValidationReport };
}

async function expectValidationReportConforms(root: string, name: string, report: WorkItemValidationReport): Promise<void> {
  const schemaRoot = join(packageRoot, 'schemas');
  const schemaPath = join(schemaRoot, 'sdlc-work-item-validation', 'v2', 'sdlc-work-item-validation.schema.json');
  const documentPath = join(root, `${name}.report.json`);
  await writeFile(documentPath, JSON.stringify(report));
  const environment = { ...process.env, HOME: join(root, '.schema-validate-home') };
  delete environment.SDLC_CONFIG;
  await expect(execFileAsync(validatorExecutable(), ['--root', schemaRoot, '--schema', schemaPath, '--document', documentPath], { encoding: 'utf8', env: environment }), name).resolves.toBeDefined();
}

function policyFindings(report: WorkItemValidationReport): string[] {
  return report.findings.filter((finding) => finding.startsWith('Dependency policy:'));
}

describe('work-item dependsOn entries of other repositories', { timeout: 60_000 }, () => {
  // SDLC-TEST-CASE: WI-0151-10000000_TC-FOREIGN-RESOLVED
  it('WI-0151-10000000_TC-FOREIGN-RESOLVED resolves a dependency on another repository\'s work item from the registered checkout\'s primary branch', async () => {
    const { root } = await v4Repository();
    const b = await foreignRepository();
    // B's primary branch is main (no master); its checked-out branch has no WI-0002 record.
    await git(b.root, ['branch', '-m', 'master', 'main']);
    await git(b.root, ['switch', '--quiet', '--create', 'work']);
    await rm(join(b.root, '.docs', 'work-items', 'WI-0002'), { recursive: true, force: true });
    await commitAll(b.root, 'drop WI-0002 on work');
    const canonical = globalWorkItemReference(b.id, 'WI-0002');
    const entry = canonical.replace(/%2F/gu, '%2f');
    expect(entry).not.toBe(canonical);
    await setDependsOn(root, 'WI-0001', [entry]);

    const { code, report } = await validateThroughCli(root, registryOf(b.root));
    const label = report.findings.join('\n');
    expect(code, label).toBe(0);
    expect(report.valid, label).toBe(true);
    expect(dependencyReferences(report)).toEqual([
      expect.objectContaining({ path: '$.dependsOn[0]', value: entry, category: 'target', syntaxValid: true, resolved: true }),
    ]);
    await expectValidationReportConforms(root, 'foreign-resolved', report);
  });

  // SDLC-TEST-CASE: WI-0151-10000000_TC-FOREIGN-MISSING
  it('WI-0151-10000000_TC-FOREIGN-MISSING fails a work item that an available repository lacks on its primary branch like a missing local one', async () => {
    const { root } = await v4Repository();
    const b = await foreignRepository();
    const recordOf = async (workItemId: string): Promise<string> => {
      const record = JSON.parse(await readFile(join(b.root, '.docs', 'work-items', 'WI-0002', 'work-item.json'), 'utf8')) as Record<string, any>;
      record.workItemId = workItemId;
      record.context.branch = { name: `${workItemId}-fixture`, created: false, rationale: 'Fixture context branch.' };
      record.stepsPath = `.docs/work-items/${workItemId}/steps/`;
      return `${JSON.stringify(record, null, 2)}\n`;
    };
    // WI-0007 is committed only on a branch other than master.
    await git(b.root, ['switch', '--quiet', '--create', 'side']);
    await mkdir(join(b.root, '.docs', 'work-items', 'WI-0007'), { recursive: true });
    await writeFile(join(b.root, '.docs', 'work-items', 'WI-0007', 'work-item.json'), await recordOf('WI-0007'));
    await commitAll(b.root, 'WI-0007 on side');
    await git(b.root, ['switch', '--quiet', 'master']);
    // WI-0006 exists only in B's working tree, uncommitted.
    await mkdir(join(b.root, '.docs', 'work-items', 'WI-0006'), { recursive: true });
    await writeFile(join(b.root, '.docs', 'work-items', 'WI-0006', 'work-item.json'), await recordOf('WI-0006'));

    for (const target of ['WI-0099', 'WI-0004', 'WI-0006', 'WI-0007']) {
      const entry = globalWorkItemReference(b.id, target);
      await setDependsOn(root, 'WI-0001', [entry]);
      const report = await validateWithRegistry(root, registryOf(b.root));
      const label = `${target}\n${report.findings.join('\n')}`;
      expect(report.valid, label).toBe(false);
      const references = dependencyReferences(report);
      expect(references, label).toHaveLength(1);
      expect(references[0], label).toEqual(expect.objectContaining({ path: '$.dependsOn[0]', value: entry, category: 'target', resolved: false }));
      expect(references[0]!.reason, label).toContain(b.id);
      expect(references[0]!.reason, label).toContain(target);
    }
  });

  // SDLC-TEST-CASE: WI-0151-10000000_TC-FOREIGN-UNAVAILABLE
  it('WI-0151-10000000_TC-FOREIGN-UNAVAILABLE keeps a dependency on an unavailable repository pending and exits 0', async () => {
    const { root } = await v4Repository();
    const removed = await foreignRepository();
    const branchless = await foreignRepository();
    await git(branchless.root, ['branch', '-m', 'master', 'trunk']);
    await rm(removed.root, { recursive: true, force: true });
    const cases: ReadonlyArray<readonly [string, string, Readonly<Record<string, string>> | null]> = [
      ['no configuration', branchless.id, null],
      ['registry naming only A', branchless.id, registryOf(root)],
      ['registered checkout removed', removed.id, registryOf(removed.root)],
      ['no master or main branch', branchless.id, registryOf(branchless.root)],
    ];
    for (const [name, repositoryId, repositories] of cases) {
      const entry = globalWorkItemReference(repositoryId, 'WI-0002');
      await setDependsOn(root, 'WI-0001', [entry]);
      const { code, report } = await validateThroughCli(root, repositories);
      const label = `${name}\n${report.findings.join('\n')}`;
      expect(code, label).toBe(0);
      expect(report.valid, label).toBe(true);
      const references = dependencyReferences(report);
      expect(references, label).toHaveLength(1);
      expect(references[0], label).toEqual(expect.objectContaining({ path: '$.dependsOn[0]', value: entry, category: 'pending', resolved: false }));
      expect(references[0]!.reason, label).toContain(repositoryId);
      expect(references[0]!.reason, label).toContain('WI-0002');
      expect(report.pendingReferenceCount ?? 0, label).toBeGreaterThanOrEqual(1);
    }
  });

  // SDLC-TEST-CASE: WI-0151-10000000_TC-FOREIGN-BARE-ID
  it('WI-0151-10000000_TC-FOREIGN-BARE-ID resolves a bare ID inside another repository\'s record in that repository', async () => {
    const { root } = await v4Repository();
    const b = await foreignRepository();
    await setDependsOn(root, 'WI-0001', [globalWorkItemReference(b.id, 'WI-0002')]);

    // Run 1: B's WI-0002 names B's own WI-0001, which declares nothing; resolving it in A would close a cycle.
    await commitDependsOn(b.root, 'WI-0002', ['WI-0001']);
    let report = await validateWithRegistry(root, registryOf(b.root));
    let label = report.findings.join('\n');
    expect(report.valid, label).toBe(true);
    expect(cycleFindings(report), label).toEqual([]);
    expect(policyFindings(report), label).toEqual([]);

    // Run 2: B's WI-0002 names WI-0005, which A has qualified and B's primary branch lacks.
    await rm(join(b.root, '.docs', 'work-items', 'WI-0005'), { recursive: true, force: true });
    await commitAll(b.root, 'drop WI-0005');
    await commitDependsOn(b.root, 'WI-0002', ['WI-0005']);
    report = await validateWithRegistry(root, registryOf(b.root));
    label = report.findings.join('\n');
    expect(report.valid, label).toBe(false);
    const findings = policyFindings(report);
    expect(findings, label).toHaveLength(1);
    expect(findings[0], label).toContain('WI-0005');
    expect(findings[0], label).toContain(b.id);
  });

  // SDLC-TEST-CASE: WI-0151-10000000_TC-CROSS-REPOSITORY-CYCLE
  it('WI-0151-10000000_TC-CROSS-REPOSITORY-CYCLE finds cycles through another repository and writes their nodes repository-qualified', async () => {
    const { root, current } = await v4Repository();
    const b = await foreignRepository();
    await setDependsOn(root, 'WI-0001', [globalWorkItemReference(b.id, 'WI-0002')]);

    // Run 1: the cycle returns to A through a global reference; the registry names only B.
    await commitDependsOn(b.root, 'WI-0002', [globalWorkItemReference(current, 'WI-0001')]);
    let report = await validateWithRegistry(root, registryOf(b.root));
    expect(report.valid, report.findings.join('\n')).toBe(false);
    expect(cycleFindings(report)).toEqual([`Dependency policy: dependency cycle ${current}/WI-0001 -> ${b.id}/WI-0002 -> ${current}/WI-0001.`]);

    // Run 2: a cycle inside B, by bare IDs; A's WI-0002 and WI-0003 declare nothing.
    await commitDependsOn(b.root, 'WI-0002', ['WI-0003']);
    await commitDependsOn(b.root, 'WI-0003', ['WI-0002']);
    report = await validateWithRegistry(root, registryOf(b.root));
    expect(report.valid, report.findings.join('\n')).toBe(false);
    expect(cycleFindings(report)).toEqual([`Dependency policy: dependency cycle ${b.id}/WI-0002 -> ${b.id}/WI-0003 -> ${b.id}/WI-0002.`]);
  });

  // SDLC-TEST-CASE: WI-0151-10000000_TC-FOREIGN-TRAVERSAL-ONCE
  it('WI-0151-10000000_TC-FOREIGN-TRAVERSAL-ONCE reports a shared foreign dependency once and does not follow an unavailable deeper entry', async () => {
    const { root } = await v4Repository();
    const b = await foreignRepository();
    const shared = globalWorkItemReference(b.id, 'WI-0004');
    await setDependsOn(root, 'WI-0001', ['WI-0002', 'WI-0003']);
    await setDependsOn(root, 'WI-0002', [shared]);
    await setDependsOn(root, 'WI-0003', [shared, globalWorkItemReference(OTHER_REPOSITORY, 'WI-0009')]);
    const report = await validateWithRegistry(root, registryOf(b.root));
    const label = report.findings.join('\n');
    expect(report.valid, label).toBe(false);
    const findings = policyFindings(report);
    expect(findings, label).toHaveLength(1);
    expect(findings[0], label).toContain('WI-0004');
    expect(findings[0], label).toContain(b.id);
    expect(report.findings.filter((finding) => finding.includes(OTHER_REPOSITORY)), label).toEqual([]);
    expect(cycleFindings(report), label).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0151-10000000_TC-REF-RESOLVE-UNCHANGED
  it('WI-0151-10000000_TC-REF-RESOLVE-UNCHANGED keeps ref resolve from resolving another repository whatever the registry holds', async () => {
    const { root, current } = await v4Repository();
    const b = await foreignRepository();
    const args = ['ref', 'resolve', '--ref', globalWorkItemReference(b.id, 'WI-0002'), '--json'];
    const registered = await runCli(root, args, registryOf(b.root));
    const unconfigured = await runCli(root, args, null);
    expect(registered.code).toBe(1);
    expect(unconfigured.code).toBe(1);
    expect(registered.stdout).toBe(unconfigured.stdout);
    const response = JSON.parse(registered.stdout) as { valid: boolean; findings: string[] };
    expect(response.valid).toBe(false);
    expect(response.findings.some((finding) => finding.includes(`belongs to repository ${b.id}, not ${current}`)), response.findings.join('\n')).toBe(true);
  });

  // SDLC-TEST-CASE: WI-0151-10000000_TC-SKILL-GUIDANCE
  it('WI-0151-10000000_TC-SKILL-GUIDANCE documents dependencies on other repositories in the SKILL.md dependency section', async () => {
    const skill = await readFile(join(packageRoot, 'SKILL.md'), 'utf8');
    const section = flat(skill.slice(skill.indexOf('### Dependencies, references, and ordering'), skill.indexOf('## 6. Task processing')));
    expect(section).toContain('`repositories` registry of the sdlc configuration');
    expect(section).toContain('whose `repositoryIdentifier` equals the entry\'s repository ID');
    expect(section).toContain('from the committed tree of that checkout\'s primary branch');
    expect(section).toContain('never from its working tree');
    expect(section).toMatch(/is reported as a `pending` reference while that repository is not available/u);
    expect(section).toContain('fails like a missing local work item');
    expect(section).toContain('A bare ID inside another repository\'s record names that repository');
    expect(section).toContain('`<repository-id>/<WI>`');
    expect(section).toContain('`ref resolve` does not resolve other repositories');
  });
});

/**
 * A temporary repository on master that no earlier call has passed to repositoryIdentifier, with `origin` as its
 * `remote.origin.url` when given. The origin URLs are never contacted.
 */
async function identifierRepository(origin: string | undefined): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'sdlc-work-item-dependencies-identifier-'));
  temporaryDirectories.push(root);
  await git(root, ['init', '--quiet', '--initial-branch=master']);
  if (origin !== undefined) await git(root, ['config', 'remote.origin.url', origin]);
  return root;
}

/** Run `action` with the given variables set in process.env, and restore each one afterwards (unset when it was unset). */
async function withEnvironment<T>(variables: Readonly<Record<string, string>>, action: () => Promise<T>): Promise<T> {
  const saved = Object.fromEntries(Object.keys(variables).map((name) => [name, process.env[name]] as const));
  try {
    Object.assign(process.env, variables);
    return await action();
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

describe('repositoryIdentifier under inherited Git repository variables', { timeout: 60_000 }, () => {
  // SDLC-TEST-CASE: WI-0185-10000000_TC-IDENTIFIER-OWN-REPOSITORY
  it('WI-0185-10000000_TC-IDENTIFIER-OWN-REPOSITORY returns each repository\'s own identifier while another repository\'s Git variables are set', async () => {
    const a = await identifierRepository('https://example.invalid/wi-0185/inherited.git');
    const b = await identifierRepository('git@example.invalid:wi-0185/own.git');
    const c = await identifierRepository(undefined);
    const gitDirectory = join(a, '.git');
    const [bIdentifier, cIdentifier] = await withEnvironment({
      GIT_DIR: gitDirectory,
      GIT_COMMON_DIR: gitDirectory,
      GIT_WORK_TREE: a,
      GIT_INDEX_FILE: join(gitDirectory, 'index'),
      GIT_OBJECT_DIRECTORY: join(gitDirectory, 'objects'),
    }, async () => [await repositoryIdentifier(b), await repositoryIdentifier(c)]);
    expect(bIdentifier).toBe('example.invalid/wi-0185/own');
    expect(cIdentifier).toBe(`local/${basename(c)}`);
    expect([bIdentifier, cIdentifier]).not.toContain('example.invalid/wi-0185/inherited');
  });

  // SDLC-TEST-CASE: WI-0185-10000000_TC-VALIDATE-UNDER-GIT-DIR
  it('WI-0185-10000000_TC-VALIDATE-UNDER-GIT-DIR catches a dependency on a work item a registered repository lacks when GIT_DIR is set, and resolves one it has', async () => {
    // A, the validated repository, and B, the registered checkout, have distinct origins; B's ID is written out, so
    // no repositoryIdentifier call on B's root precedes the validation. A's origin is a local bare clone holding
    // master, so the branch policy's check of the merge target on the remote stays local.
    const a = await createDependencyRepository();
    const aOrigin = `${a}-origin.git`;
    temporaryDirectories.push(aOrigin);
    await execFileAsync('git', ['clone', '--quiet', '--bare', a, aOrigin], { encoding: 'utf8' });
    await git(a, ['remote', 'add', 'origin', aOrigin]);
    await setSchemaAndBaseline(a, 'WI-0001', WORK_ITEM_V4, undefined);
    const b = await createDependencyRepository();
    await git(b, ['config', 'remote.origin.url', 'https://example.invalid/wi-0185/registered.git']);
    const bId = 'example.invalid/wi-0185/registered';
    const hookEnvironment = { GIT_DIR: join(a, '.git') };

    // Run 1: WI-0099 is not on B's primary branch.
    const missing = globalWorkItemReference(bId, 'WI-0099');
    await commitDependsOn(a, 'WI-0001', [missing]);
    let run = await withEnvironment(hookEnvironment, () => validateThroughCli(a, registryOf(b)));
    let label = run.report.findings.join('\n');
    expect(run.code, label).toBe(1);
    expect(run.report.valid, label).toBe(false);
    let references = dependencyReferences(run.report);
    expect(references, label).toEqual([
      expect.objectContaining({ path: '$.dependsOn[0]', value: missing, category: 'target', resolved: false }),
    ]);
    expect(references[0]!.reason, label).toContain(bId);
    expect(references.filter((reference) => reference.category === 'pending'), label).toEqual([]);

    // Run 2: WI-0002 is committed on B's primary branch.
    const present = globalWorkItemReference(bId, 'WI-0002');
    await commitDependsOn(a, 'WI-0001', [present]);
    run = await withEnvironment(hookEnvironment, () => validateThroughCli(a, registryOf(b)));
    label = run.report.findings.join('\n');
    expect(run.code, label).toBe(0);
    expect(run.report.valid, label).toBe(true);
    references = dependencyReferences(run.report);
    expect(references, label).toEqual([
      expect.objectContaining({ path: '$.dependsOn[0]', value: present, category: 'target', resolved: true }),
    ]);
  });

  // SDLC-TEST-CASE: WI-0185-10000000_TC-SKILL-LIMITATION-REMOVED
  it('WI-0185-10000000_TC-SKILL-LIMITATION-REMOVED the SKILL.md dependency section no longer states the linked-worktree GIT_DIR limitation', async () => {
    const skill = await readFile(join(packageRoot, 'SKILL.md'), 'utf8');
    const section = flat(skill.slice(skill.indexOf('### Dependencies, references, and ordering'), skill.indexOf('## 6. Task processing')));
    expect(section).toContain('### Dependencies, references, and ordering');
    expect(section).not.toContain('Git exports `GIT_DIR`');
    expect(section).not.toContain('`repositoryIdentifier` inherits');
  });
});

const COMPLEXITY_RATINGS = ['planning', 'implementation', 'testing'] as const;
const COMPLEXITY_VALUES = ['routine', 'moderate', 'high'] as const;

/** Set or remove `complexity`, and optionally set `status`, on a fixture work-item record. */
async function setComplexity(root: string, workItemId: string, complexity: unknown, status?: string): Promise<void> {
  const path = join(root, '.docs', 'work-items', workItemId, 'work-item.json');
  const record = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
  if (complexity === undefined) delete record.complexity;
  else record.complexity = complexity;
  if (status !== undefined) record.status = status;
  await writeFile(path, `${JSON.stringify(record, null, 2)}\n`);
}

/** A schema finding line that rejects a property of the record root as an additional property. */
const ROOT_ADDITIONAL_PROPERTY = /^\s*\$ \[additionalProperties\]/mu;

describe('work-item complexity validation', { timeout: 60_000 }, () => {
  // SDLC-TEST-CASE: WI-0098-10000000_TC-COMPLEXITY-ACCEPTED
  it('WI-0098-10000000_TC-COMPLEXITY-ACCEPTED accepts a record without complexity and every rating value, also on a complete record', async () => {
    const root = await createDependencyRepository();
    // Rotating the values gives each rating each of the three values across the three rated variants.
    const rated = COMPLEXITY_VALUES.map((_, shift) => Object.fromEntries(
      COMPLEXITY_RATINGS.map((rating, index) => [rating, COMPLEXITY_VALUES[(index + shift) % COMPLEXITY_VALUES.length]]),
    ));
    for (const rating of COMPLEXITY_RATINGS) {
      expect(new Set(rated.map((complexity) => complexity[rating])), rating).toEqual(new Set(COMPLEXITY_VALUES));
    }
    for (const complexity of [undefined, ...rated]) {
      await setComplexity(root, 'WI-0001', complexity);
      const report = await validate(root);
      const label = `${JSON.stringify(complexity)}\n${report.findings.join('\n')}`;
      expect(report.findings, label).toEqual([]);
      expect(report.valid, label).toBe(true);
      expect(workItemObject(report).schemaFindings ?? [], label).toEqual([]);
    }

    // A complete record: the ratings add no schema finding and do not change its validity.
    await setComplexity(root, 'WI-0001', undefined, 'complete');
    const withoutRatings = await validate(root);
    await setComplexity(root, 'WI-0001', { planning: 'high', implementation: 'moderate', testing: 'routine' }, 'complete');
    const withRatings = await validate(root);
    const completeSchemaFindings = workItemObject(withRatings).schemaFindings ?? [];
    expect(completeSchemaFindings, completeSchemaFindings.join('\n')).toEqual([]);
    expect(withRatings.valid, withRatings.findings.join('\n')).toBe(withoutRatings.valid);
    expect(withRatings.findings).toEqual(withoutRatings.findings);

    const schema = JSON.parse(await readFile(join(packageRoot, 'schemas', 'work-item', 'v3', 'work-item.schema.json'), 'utf8')) as Record<string, any>;
    expect(schema.required).not.toContain('complexity');
    const property = schema.properties.complexity as Record<string, any> | undefined;
    expect(property, 'complexity property').toBeDefined();
    expect(property!.type).toBe('object');
    expect(property!.additionalProperties).toBe(false);
    expect([...property!.required].sort()).toEqual([...COMPLEXITY_RATINGS].sort());
    expect(Object.keys(property!.properties).sort()).toEqual([...COMPLEXITY_RATINGS].sort());
    for (const rating of COMPLEXITY_RATINGS) {
      expect(property!.properties[rating].type, rating).toBe('string');
      expect(new Set(property!.properties[rating].enum), rating).toEqual(new Set(COMPLEXITY_VALUES));
    }
    expect(typeof property!.description).toBe('string');
    expect(property!.description.length).toBeGreaterThan(0);
  });

  // SDLC-TEST-CASE: WI-0098-10000000_TC-COMPLEXITY-REJECTED
  it('WI-0098-10000000_TC-COMPLEXITY-REJECTED rejects malformed complexity at its own location', async () => {
    const root = await createDependencyRepository();
    const ratings = { planning: 'routine', implementation: 'moderate', testing: 'high' };
    const variants: ReadonlyArray<readonly [string, unknown, RegExp]> = [
      ['capitalized value', { ...ratings, implementation: 'Moderate' }, /^\s*\/complexity\/implementation \[enum\]/mu],
      ['value outside the scale', { ...ratings, planning: 'low' }, /^\s*\/complexity\/planning \[enum\]/mu],
      ['number', { ...ratings, testing: 2 }, /^\s*\/complexity\/testing \[(?:type|enum)\]/mu],
      ['missing rating', { planning: 'routine', implementation: 'high' }, /^\s*\/complexity \[required\]/mu],
      ['extra key', { ...ratings, priority: 'high' }, /^\s*\/complexity \[additionalProperties\]/mu],
      ['not an object', 'moderate', /^\s*\/complexity \[type\]/mu],
    ];
    for (const [name, complexity, location] of variants) {
      await setComplexity(root, 'WI-0001', complexity);
      const report = await validate(root);
      const schemaFindings = workItemObject(report).schemaFindings ?? [];
      const label = `${name}\n${schemaFindings.join('\n')}`;
      expect(report.valid, label).toBe(false);
      expect(schemaFindings.some((finding) => location.test(finding)), label).toBe(true);
      // Before this change, every complexity was rejected only as an additional property of the record root.
      expect(schemaFindings.some((finding) => ROOT_ADDITIONAL_PROPERTY.test(finding)), label).toBe(false);
    }
  });

  // SDLC-TEST-CASE: WI-0098-10000000_TC-V4-COMPLEXITY
  it('WI-0098-10000000_TC-V4-COMPLEXITY accepts complexity on a work-item v4 record and rejects malformed complexity there', async () => {
    const root = await createDependencyRepository();
    await setSchemaAndBaseline(root, 'WI-0001', WORK_ITEM_V4, undefined);
    const rated = COMPLEXITY_VALUES.map((_, shift) => Object.fromEntries(
      COMPLEXITY_RATINGS.map((rating, index) => [rating, COMPLEXITY_VALUES[(index + shift) % COMPLEXITY_VALUES.length]]),
    ));
    for (const complexity of [undefined, ...rated]) {
      await setComplexity(root, 'WI-0001', complexity);
      const report = await validate(root);
      const label = `v4 ${JSON.stringify(complexity)}\n${report.findings.join('\n')}`;
      expect(report.findings, label).toEqual([]);
      expect(report.valid, label).toBe(true);
    }

    await setComplexity(root, 'WI-0001', { planning: 'high', implementation: 'moderate', testing: 'routine' }, 'complete');
    const complete = await validate(root);
    const completeSchemaFindings = workItemObject(complete).schemaFindings ?? [];
    expect(completeSchemaFindings, completeSchemaFindings.join('\n')).toEqual([]);

    const ratings = { planning: 'routine', implementation: 'moderate', testing: 'high' };
    const variants: ReadonlyArray<readonly [string, unknown, RegExp]> = [
      ['value outside the scale', { ...ratings, planning: 'low' }, /^\s*\/complexity\/planning \[enum\]/mu],
      ['missing rating', { planning: 'routine', implementation: 'high' }, /^\s*\/complexity \[required\]/mu],
    ];
    for (const [name, complexity, location] of variants) {
      await setComplexity(root, 'WI-0001', complexity, 'planned');
      const report = await validate(root);
      const schemaFindings = workItemObject(report).schemaFindings ?? [];
      const label = `v4 ${name}\n${schemaFindings.join('\n')}`;
      expect(report.valid, label).toBe(false);
      expect(schemaFindings.some((finding) => location.test(finding)), label).toBe(true);
      expect(schemaFindings.some((finding) => ROOT_ADDITIONAL_PROPERTY.test(finding)), label).toBe(false);
    }
  });
});

/** Set or remove `authoredBy` and `fromRepository` on a fixture work-item record. */
async function setOrigin(root: string, workItemId: string, origin: Readonly<Record<'authoredBy' | 'fromRepository', unknown>>): Promise<void> {
  const path = join(root, '.docs', 'work-items', workItemId, 'work-item.json');
  const record = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
  for (const [key, value] of Object.entries(origin)) {
    if (value === undefined) delete record[key];
    else record[key] = value;
  }
  await writeFile(path, `${JSON.stringify(record, null, 2)}\n`);
}

describe('work-item v4 request origin', { timeout: 60_000 }, () => {
  // SDLC-TEST-CASE: WI-0150-10000000_TC-WORK-ITEM-ORIGIN
  it('WI-0150-10000000_TC-WORK-ITEM-ORIGIN accepts the optional origin properties on v4 records and rejects invalid values at their path', async () => {
    const root = await createDependencyRepository();
    await setSchemaAndBaseline(root, 'WI-0001', WORK_ITEM_V4, undefined);
    for (const origin of [
      { authoredBy: 'sdlc-steward', fromRepository: 'other-repository' },
      { authoredBy: undefined, fromRepository: undefined },
    ]) {
      await setOrigin(root, 'WI-0001', origin);
      const report = await validate(root);
      const label = JSON.stringify(origin);
      expect(report.findings, label).toEqual([]);
      expect(report.valid, label).toBe(true);
      expect(workItemObject(report).schemaFindings ?? [], label).toEqual([]);
    }
    for (const key of ['authoredBy', 'fromRepository'] as const) {
      for (const value of ['', 7]) {
        await setOrigin(root, 'WI-0001', { authoredBy: 'sdlc-steward', fromRepository: 'other-repository', [key]: value });
        const report = await validate(root);
        const schemaFindings = workItemObject(report).schemaFindings ?? [];
        const label = `${key}=${JSON.stringify(value)}\n${schemaFindings.join('\n')}`;
        expect(report.valid, label).toBe(false);
        expect(schemaFindings.some((finding) => new RegExp(`/${key}\\b`, 'u').test(finding)), label).toBe(true);
        expect(schemaFindings.some((finding) => /additional/iu.test(finding)), label).toBe(false);
      }
    }
  });
});

/** Give a fixture work item one requirement `<id>_REQ_001` with the acceptance criterion `<id>_REQ_001_AC_001`, optionally extended. */
async function setRequirement(root: string, workItemId: string, extend: Record<string, unknown> = {}, criterionExtend: Record<string, unknown> = {}, schema?: string): Promise<void> {
  const path = join(root, '.docs', 'work-items', workItemId, 'work-item.json');
  const record = JSON.parse(await readFile(path, 'utf8')) as Record<string, any>;
  record.requirements = {
    items: [{
      id: `${workItemId}_REQ_001`,
      name: 'fixture-requirement',
      description: 'The fixture requirement.',
      reason: 'The fixture needs one.',
      acceptanceCriteria: [{ id: `${workItemId}_REQ_001_AC_001`, description: 'The fixture criterion.', ...criterionExtend }],
      ...extend,
    }],
  };
  if (schema !== undefined) {
    record.schema = schema;
    delete record.baseline;
  }
  await writeFile(path, `${JSON.stringify(record, null, 2)}\n`);
}

const HISTORY_ENTRY = { previousDescription: 'The earlier wording.', reason: 'A later work item landed.', conflictRefs: ['WI-0001_REQ_001'] };
const AMENDS_ENTRIES = [
  { ref: 'WI-0001_REQ_001', kind: 'supersedes', reason: 'The requirement is replaced.' },
  { ref: 'WI-0001_REQ_001_AC_001', kind: 'amends', reason: 'The criterion changes.' },
];

describe('work-item amendment links and history validation (WI-0259)', { timeout: 60_000 }, () => {
  // SDLC-TEST-CASE: WI-0259-10000000_TC-RECORDS-ACCEPTED
  it('WI-0259-10000000_TC-RECORDS-ACCEPTED accepts amends links on a v4 requirement and amendmentHistory entries on v3 and v4 requirements and criteria', async () => {
    const root = await createDependencyRepository();
    await setRequirement(root, 'WI-0001', {}, {}, WORK_ITEM_V4);
    await setRequirement(root, 'WI-0002', { amends: AMENDS_ENTRIES }, {}, WORK_ITEM_V4);
    const amends = await validate(root, 'WI-0002');
    expect(amends.findings, amends.findings.join('\n')).toEqual([]);
    expect(amends.valid, 'v4 amends').toBe(true);
    for (const schema of [WORK_ITEM_V3, WORK_ITEM_V4]) {
      await setRequirement(root, 'WI-0002', { amendmentHistory: [HISTORY_ENTRY] }, { amendmentHistory: [HISTORY_ENTRY] }, schema);
      const report = await validate(root, 'WI-0002');
      expect(report.findings, `${schema}\n${report.findings.join('\n')}`).toEqual([]);
      expect(report.valid, schema).toBe(true);
      expect(workItemObject(report).schemaFindings ?? [], schema).toEqual([]);
    }
  });

  // SDLC-TEST-CASE: WI-0259-10000000_TC-RECORDS-REFUSED
  it('WI-0259-10000000_TC-RECORDS-REFUSED refuses links that name no requirement or criterion of another work item, and incomplete link and history entries', async () => {
    const root = await createDependencyRepository();
    await setRequirement(root, 'WI-0001', {}, {}, WORK_ITEM_V4);
    const valid = { amends: AMENDS_ENTRIES, amendmentHistory: [HISTORY_ENTRY] };
    const variants: ReadonlyArray<readonly [string, Record<string, unknown>, Record<string, unknown>, RegExp]> = [
      ['an amends ref naming no requirement', { ...valid, amends: [{ ...AMENDS_ENTRIES[0], ref: 'WI-0099_REQ_001' }] }, {}, /\$\.requirements\.items\[0\]\.amends\[0\]\.ref\b.*WI-0099_REQ_001/u],
      ['an amends ref naming no acceptance criterion of an existing work item', { ...valid, amends: [{ ...AMENDS_ENTRIES[1], ref: 'WI-0001_REQ_001_AC_009' }] }, {}, /\$\.requirements\.items\[0\]\.amends\[0\]\.ref\b.*WI-0001_REQ_001_AC_009/u],
      ['an amends ref naming the work item\'s own requirement', { ...valid, amends: [{ ...AMENDS_ENTRIES[0], ref: 'WI-0002_REQ_001' }] }, {}, /\$\.requirements\.items\[0\]\.amends\[0\]\.ref\b.*WI-0002_REQ_001/u],
      ['a conflictRefs entry naming no requirement', { ...valid, amendmentHistory: [{ ...HISTORY_ENTRY, conflictRefs: ['WI-0001_REQ_009'] }] }, {}, /\$\.requirements\.items\[0\]\.amendmentHistory\[0\]\.conflictRefs\[0\].*WI-0001_REQ_009/u],
      ['a conflictRefs entry naming the work item\'s own criterion', valid, { amendmentHistory: [{ ...HISTORY_ENTRY, conflictRefs: ['WI-0002_REQ_001_AC_001'] }] }, /\$\.requirements\.items\[0\]\.acceptanceCriteria\[0\]\.amendmentHistory\[0\]\.conflictRefs\[0\].*WI-0002_REQ_001_AC_001/u],
      ['an amends kind other than amends and supersedes', { ...valid, amends: [{ ...AMENDS_ENTRIES[0], kind: 'replaces' }] }, {}, /^\s*\/requirements\/items\/0\/amends\/0\/kind \[enum\]/mu],
      ['an amends entry without reason', { ...valid, amends: [{ ref: 'WI-0001_REQ_001', kind: 'amends' }] }, {}, /^\s*\/requirements\/items\/0\/amends\/0 \[required\].*reason/mu],
      ['an amendmentHistory entry without previousDescription', { ...valid, amendmentHistory: [{ reason: 'why' }] }, {}, /^\s*\/requirements\/items\/0\/amendmentHistory\/0 \[required\].*previousDescription/mu],
      ['an amendmentHistory entry without reason', valid, { amendmentHistory: [{ previousDescription: 'before' }] }, /^\s*\/requirements\/items\/0\/acceptanceCriteria\/0\/amendmentHistory\/0 \[required\].*reason/mu],
    ];
    for (const [name, requirement, criterion, location] of variants) {
      await setRequirement(root, 'WI-0002', requirement, criterion, WORK_ITEM_V4);
      const report = await validate(root, 'WI-0002');
      const label = `${name}\n${workItemObject(report).findings.join('\n')}`;
      expect(report.valid, label).toBe(false);
      expect(workItemObject(report).findings.some((finding) => location.test(finding)), label).toBe(true);
    }
    // Control: the unchanged valid record is accepted, so each refusal above comes from its one change.
    await setRequirement(root, 'WI-0002', valid, {}, WORK_ITEM_V4);
    expect((await validate(root, 'WI-0002')).findings).toEqual([]);
  });
});

const DEPENDENTS_PATH = '.docs/work-item-dependents.json';
const DEPENDENTS_SCHEMA = 'https://schemas.handschuh.dev/sdlc/work-item-dependents/v1';
const DEPENDENTS_SCHEMA_PATH = 'work-item-dependents/v1/work-item-dependents.schema.json';

interface CommandRun {
  readonly code: number;
  readonly stdout: readonly string[];
  readonly stderr: readonly string[];
}

/**
 * Run `work-item update-dependents --repository-root <root>` through main() in `root`, with a temporary HOME and
 * XDG_CONFIG_HOME and SDLC_CONFIG unset, capturing one entry per console.log and console.error call.
 */
async function updateDependents(root: string): Promise<CommandRun> {
  const home = await mkdtemp(join(tmpdir(), 'sdlc-work-item-dependents-home-'));
  temporaryDirectories.push(home);
  const stdout: string[] = [];
  const stderr: string[] = [];
  const saved = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, SDLC_CONFIG: process.env.SDLC_CONFIG };
  const log = vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => { stdout.push(values.join(' ')); });
  const error = vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => { stderr.push(values.join(' ')); });
  const originalCwd = process.cwd();
  try {
    process.env.HOME = home;
    process.env.XDG_CONFIG_HOME = home;
    delete process.env.SDLC_CONFIG;
    process.chdir(root);
    const code = await main(['work-item', 'update-dependents', '--repository-root', root]);
    return { code, stdout, stderr };
  } finally {
    process.chdir(originalCwd);
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    log.mockRestore();
    error.mockRestore();
  }
}

/** The bytes of a repository file, or null when it does not exist. */
async function fileBytes(root: string, path: string): Promise<string | null> {
  try {
    return await readFile(join(root, path), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

async function gitOutput(root: string, args: readonly string[]): Promise<string> {
  return (await execFileAsync('git', ['-C', root, ...args], { encoding: 'utf8' })).stdout;
}

/** The map of the TC-MAP-WRITTEN input: WI-0001 -> WI-0002, WI-0003 -> WI-0002 and WI-0005, WI-0005 declares none. */
async function declareMapWrittenDependencies(root: string): Promise<void> {
  await setDependsOn(root, 'WI-0001', ['WI-0002']);
  await setDependsOn(root, 'WI-0003', ['WI-0002', 'WI-0005']);
  await setDependsOn(root, 'WI-0005', []);
}

describe('work-item update-dependents', { timeout: 60_000 }, () => {
  // SDLC-TEST-CASE: WI-0171-10000000_TC-MAP-WRITTEN
  it('WI-0171-10000000_TC-MAP-WRITTEN writes the inverse of the declared dependencies as a valid map and changes nothing else', async () => {
    const root = await createDependencyRepository();
    await declareMapWrittenDependencies(root);
    await commitAll(root, 'declare dependencies');
    const head = (await gitOutput(root, ['rev-parse', 'HEAD'])).trim();
    const records = Object.fromEntries(await Promise.all(QUALIFIED.map(async (id) => [id, await fileBytes(root, `.docs/work-items/${id}/work-item.json`)] as const)));

    const run = await updateDependents(root);
    expect(run.code, run.stderr.join('\n')).toBe(0);
    expect(run.stdout).toHaveLength(1);
    expect(run.stdout[0]).toContain(DEPENDENTS_PATH);
    expect(run.stderr).toEqual([]);

    const map = JSON.parse((await fileBytes(root, DEPENDENTS_PATH))!) as { schema: string; dependents: Record<string, string[]> };
    expect(map).toEqual({ schema: DEPENDENTS_SCHEMA, dependents: { 'WI-0002': ['WI-0001', 'WI-0003'], 'WI-0005': ['WI-0003'] } });
    expect(Object.keys(map)).toEqual(['schema', 'dependents']);
    expect(Object.keys(map.dependents)).toEqual(['WI-0002', 'WI-0005']);

    expect(await validateAgainstSchema(DEPENDENTS_SCHEMA_PATH, map, packageRoot)).toEqual([]);
    const altered: ReadonlyArray<readonly [string, unknown]> = [
      ['added root property', { ...map, extra: true }],
      ['dependents value that is not an array', { ...map, dependents: { ...map.dependents, 'WI-0002': 'WI-0001' } }],
      ['dependents value with a non-ID', { ...map, dependents: { ...map.dependents, 'WI-0002': ['not-an-id'] } }],
    ];
    for (const [name, document] of altered) {
      expect((await validateAgainstSchema(DEPENDENTS_SCHEMA_PATH, document, packageRoot)).length, name).toBeGreaterThan(0);
    }

    expect(await gitOutput(root, ['status', '--porcelain', '--untracked-files=all'])).toBe(`?? ${DEPENDENTS_PATH}\n`);
    expect((await gitOutput(root, ['rev-parse', 'HEAD'])).trim()).toBe(head);
    for (const id of QUALIFIED) expect(await fileBytes(root, `.docs/work-items/${id}/work-item.json`), id).toBe(records[id]);
  });

  // SDLC-TEST-CASE: WI-0171-10000000_TC-CURRENT-AND-FOREIGN-ENTRIES
  it('WI-0171-10000000_TC-CURRENT-AND-FOREIGN-ENTRIES records a global reference to this repository as its bare ID and not one to another repository', async () => {
    const { root, current } = await v4Repository();
    await setDependsOn(root, 'WI-0001', [globalWorkItemReference(current, 'WI-0002'), globalWorkItemReference(OTHER_REPOSITORY, 'WI-0009')]);

    const run = await updateDependents(root);
    expect(run.code, run.stderr.join('\n')).toBe(0);
    const text = (await fileBytes(root, DEPENDENTS_PATH))!;
    const map = JSON.parse(text) as { dependents: Record<string, string[]> };
    expect(map.dependents).toEqual({ 'WI-0002': ['WI-0001'] });
    expect(text).not.toContain('sdlc://');
    expect(text).not.toContain('WI-0009');
  });

  // SDLC-TEST-CASE: WI-0171-10000000_TC-REBUILD
  it('WI-0171-10000000_TC-REBUILD drops a removed dependency, writes an empty map for no dependencies, and keeps an unchanged map byte-identical', async () => {
    const root = await createDependencyRepository();
    await declareMapWrittenDependencies(root);
    expect((await updateDependents(root)).code).toBe(0);

    await setDependsOn(root, 'WI-0001', []);
    const first = await updateDependents(root);
    expect(first.code, first.stderr.join('\n')).toBe(0);
    expect((JSON.parse((await fileBytes(root, DEPENDENTS_PATH))!) as { dependents: unknown }).dependents)
      .toEqual({ 'WI-0002': ['WI-0003'], 'WI-0005': ['WI-0003'] });

    for (const id of QUALIFIED) await setDependsOn(root, id, undefined);
    const second = await updateDependents(root);
    expect(second.code, second.stderr.join('\n')).toBe(0);
    const emptied = (await fileBytes(root, DEPENDENTS_PATH))!;
    expect((JSON.parse(emptied) as { dependents: unknown }).dependents).toEqual({});

    const third = await updateDependents(root);
    expect(third.code, third.stderr.join('\n')).toBe(0);
    expect(await fileBytes(root, DEPENDENTS_PATH)).toBe(emptied);
    expect(first.stdout).toHaveLength(1);
    expect(second.stdout).toHaveLength(1);
    expect(third.stdout).toHaveLength(1);
    // Runs 1 and 2 both changed the map and report it alike; run 3 changed nothing and says so differently.
    expect(second.stdout[0]).toBe(first.stdout[0]);
    expect(third.stdout[0]).toContain(DEPENDENTS_PATH);
    expect(third.stdout[0]).not.toBe(second.stdout[0]);
  });

  // SDLC-TEST-CASE: WI-0171-10000000_TC-UNREADABLE-RECORD
  it('WI-0171-10000000_TC-UNREADABLE-RECORD stops on an unreadable work-item.json with one line and leaves the map as it was', async () => {
    const broken = '.docs/work-items/WI-0003/work-item.json';
    const expectOneLineNaming = (run: CommandRun): void => {
      expect(run.code).toBe(1);
      const lines = run.stderr.filter((line) => line.length > 0);
      expect(lines, run.stderr.join('\n')).toHaveLength(1);
      expect(lines[0]).not.toContain('\n');
      expect(lines[0]).toContain(broken);
    };

    const existing = await createDependencyRepository();
    await declareMapWrittenDependencies(existing);
    expect((await updateDependents(existing)).code).toBe(0);
    const before = await fileBytes(existing, DEPENDENTS_PATH);
    expect(before).not.toBeNull();
    await writeFile(join(existing, broken), '{ "workItemId": "WI-0003",\n  not json\n');
    expectOneLineNaming(await updateDependents(existing));
    expect(await fileBytes(existing, DEPENDENTS_PATH)).toBe(before);

    const absent = await createDependencyRepository();
    await declareMapWrittenDependencies(absent);
    await writeFile(join(absent, broken), '{ "workItemId": "WI-0003",\n  not json\n');
    expectOneLineNaming(await updateDependents(absent));
    expect(existsSync(join(absent, DEPENDENTS_PATH))).toBe(false);
  });
});

/** The request of the WI-0174 cases: overrides of a merge target, a version impact, a type and a dependency. */
const OVERRIDE_REQUEST = [
  '---',
  'title: Fixture WI-0001',
  'priority: medium',
  'workItemOverrides:',
  '  context:',
  '    mergeTarget:',
  '      branch: master',
  '  versionSuggestion:',
  '    impact: minor',
  '  type: feature',
  '  dependsOn:',
  '    - WI-0002',
  '---',
  '',
  'Fixture request.',
  '',
].join('\n');

async function writeWorkItemRequest(root: string, workItemId: string, content: string): Promise<void> {
  await writeFile(join(root, '.docs', 'work-items', workItemId, 'work-item-request.md'), content);
}

/** Change fields of a fixture work-item record; `undefined` removes a field. */
async function updateRecord(root: string, workItemId: string, update: (record: Record<string, any>) => void): Promise<void> {
  const path = join(root, '.docs', 'work-items', workItemId, 'work-item.json');
  const record = JSON.parse(await readFile(path, 'utf8')) as Record<string, any>;
  update(record);
  await writeFile(path, `${JSON.stringify(record, null, 2)}\n`);
}

function overrideFindings(report: WorkItemValidationReport): string[] {
  return workItemObject(report).findings.filter((finding) => finding.startsWith('Override policy:'));
}

describe('work-item overrides validation (WI-0174)', { timeout: 60_000 }, () => {
  // SDLC-TEST-CASE: WI-0174-10000000_TC-VALIDATE-OVERRIDES-HELD
  it('WI-0174-10000000_TC-VALIDATE-OVERRIDES-HELD accepts a record that contains every override', async () => {
    const root = await createDependencyRepository();
    await setDependsOn(root, 'WI-0001', ['WI-0002']);
    const withoutOverridesBefore = await validate(root, 'WI-0002');
    const legacyBefore = await validate(root, 'WI-0003');
    await writeWorkItemRequest(root, 'WI-0001', OVERRIDE_REQUEST);
    await writeWorkItemRequest(root, 'WI-0002', '---\ntitle: Fixture WI-0002\npriority: low\n---\n\nNo overrides.\n');
    await writeWorkItemRequest(root, 'WI-0003', '# Fixture WI-0003\n\nA legacy request.\n');

    const report = await validate(root);
    // The record holds every overridden value beside members the overrides do not set.
    const record = JSON.parse(await readFile(join(root, '.docs', 'work-items', 'WI-0001', 'work-item.json'), 'utf8')) as Record<string, any>;
    expect(Object.keys(record.versionSuggestion).length).toBeGreaterThan(1);
    expect(Object.keys(record.context).length).toBeGreaterThan(1);
    expect(overrideFindings(report)).toEqual([]);
    expect(workItemObject(report).valid, report.findings.join('\n')).toBe(true);
    expect(report.findings).toEqual([]);
    expect(report.valid).toBe(true);

    const withoutOverrides = await validate(root, 'WI-0002');
    expect(withoutOverrides.valid).toBe(true);
    expect(withoutOverrides).toEqual(withoutOverridesBefore);
    const legacy = await validate(root, 'WI-0003');
    expect(legacy.valid).toBe(true);
    expect(legacy).toEqual(legacyBefore);
  });

  // SDLC-TEST-CASE: WI-0174-10000000_TC-VALIDATE-OVERRIDES-VIOLATED
  it('WI-0174-10000000_TC-VALIDATE-OVERRIDES-VIOLATED reports each overridden value work-item.json lacks', async () => {
    const root = await createDependencyRepository();
    await writeWorkItemRequest(root, 'WI-0001', OVERRIDE_REQUEST);
    await updateRecord(root, 'WI-0001', (record) => {
      record.versionSuggestion.impact = 'revision';
      delete record.type;
      record.dependsOn = ['WI-0002', 'WI-0003'];
    });

    const report = await validate(root);
    const object = workItemObject(report);
    const findings = overrideFindings(report);
    const label = object.findings.join('\n');
    expect(report.valid, label).toBe(false);
    expect(object.valid, label).toBe(false);
    expect(findings, label).toHaveLength(3);
    for (const pointer of ['/versionSuggestion/impact', '/type', '/dependsOn']) {
      expect(findings.filter((finding) => finding.startsWith(`Override policy: ${pointer} `)), pointer).toHaveLength(1);
    }
    expect(findings.some((finding) => finding.includes('/context/mergeTarget/branch')), label).toBe(false);
    expect(object.findings.filter((finding) => !finding.startsWith('Override policy:')), label).toEqual([]);

    const home = await mkdtemp(join(tmpdir(), 'sdlc-work-item-overrides-home-'));
    temporaryDirectories.push(home);
    const output: string[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));
    const previous = { cwd: process.cwd(), home: process.env.HOME, config: process.env.SDLC_CONFIG };
    let code: number;
    try {
      process.chdir(root);
      process.env.HOME = home;
      delete process.env.SDLC_CONFIG;
      code = await main(['work-item', 'validate', '--work-item', 'WI-0001', '--json']);
    } finally {
      process.chdir(previous.cwd);
      process.env.HOME = previous.home;
      if (previous.config === undefined) delete process.env.SDLC_CONFIG;
      else process.env.SDLC_CONFIG = previous.config;
      log.mockRestore();
    }
    expect(code).toBe(1);
    const cliReport = JSON.parse(output.join('\n')) as WorkItemValidationReport;
    expect(overrideFindings(cliReport)).toEqual(findings);
    expect(await validateAgainstSchema('sdlc-work-item-validation/v2/sdlc-work-item-validation.schema.json', cliReport, packageRoot)).toEqual([]);
  });
});

/** Whether `objectId` is in the object store of `root`, asked with lazy fetching disabled so the question fetches nothing. */
async function hasObjectWithoutFetching(root: string, objectId: string): Promise<boolean> {
  try {
    await execFileAsync('git', ['-C', root, 'cat-file', '-e', objectId], { encoding: 'utf8', env: { ...process.env, GIT_NO_LAZY_FETCH: '1' } });
    return true;
  } catch {
    return false;
  }
}

async function gitStdout(root: string, args: readonly string[]): Promise<string> {
  return (await execFileAsync('git', ['-C', root, ...args], { encoding: 'utf8' })).stdout.trim();
}

describe('work-item dependsOn entries of a registered partial clone (WI-0186)', { timeout: 60_000 }, () => {
  // SDLC-TEST-CASE: WI-0186-10000000_TC-PARTIAL-CLONE-NOT-FETCHED
  it('WI-0186-10000000_TC-PARTIAL-CLONE-NOT-FETCHED reports a dependency on a work item a registered partial clone lacks locally as unresolved and does not fetch the object', async () => {
    const needed = [
      ['blob:none', 'master:.docs/work-items/WI-0002/work-item.json'],
      ['tree:0', 'master^{tree}'],
    ] as const;
    for (const [filter, objectName] of needed) {
      const { root } = await v4Repository();
      const promisor = await foreignRepository();
      await git(promisor.root, ['config', 'uploadpack.allowFilter', 'true']);
      await git(promisor.root, ['config', 'uploadpack.allowAnySHA1InWant', 'true']);
      const objectId = await gitStdout(promisor.root, ['rev-parse', objectName]);
      const cloneParent = await mkdtemp(join(tmpdir(), 'sdlc-work-item-dependencies-partial-'));
      temporaryDirectories.push(cloneParent);
      const partial = join(cloneParent, 'partial-clone');
      await execFileAsync('git', ['clone', '--quiet', '--no-checkout', `--filter=${filter}`, `file://${promisor.root}`, partial], { encoding: 'utf8' });
      const partialId = await repositoryIdentifier(partial);
      const entry = globalWorkItemReference(partialId, 'WI-0002');
      await setDependsOn(root, 'WI-0001', [entry]);

      // A full clone could not pass: the object a read needs is absent before validation.
      expect(await hasObjectWithoutFetching(partial, objectId), `${filter}: object present before validation`).toBe(false);

      const savedNoLazyFetch = process.env.GIT_NO_LAZY_FETCH;
      delete process.env.GIT_NO_LAZY_FETCH;
      let report: WorkItemValidationReport;
      try {
        report = await validateWithRegistry(root, registryOf(partial));
      } finally {
        if (savedNoLazyFetch === undefined) delete process.env.GIT_NO_LAZY_FETCH;
        else process.env.GIT_NO_LAZY_FETCH = savedNoLazyFetch;
      }

      const label = `${filter}\n${report.findings.join('\n')}`;
      expect(report.valid, label).toBe(false);
      const references = dependencyReferences(report);
      expect(references, label).toHaveLength(1);
      expect(references[0], label).toEqual(expect.objectContaining({ path: '$.dependsOn[0]', value: entry, category: 'target', resolved: false }));
      expect(references[0]!.reason, label).toContain(partialId);
      expect(references[0]!.reason, label).toContain('WI-0002');
      expect(await hasObjectWithoutFetching(partial, objectId), `${filter}: object fetched by validation`).toBe(false);
    }
  });
});
