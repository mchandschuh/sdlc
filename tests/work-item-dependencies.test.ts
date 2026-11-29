import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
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
