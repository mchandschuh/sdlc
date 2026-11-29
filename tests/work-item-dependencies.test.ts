import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { validateWorkItem, type WorkItemValidationReport } from '../src/core/work-item-validation.js';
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
