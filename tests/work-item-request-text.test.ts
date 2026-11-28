import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import YAML from 'yaml';
import { afterEach, describe, expect, it } from 'vitest';
import { validateAgainstSchema, validateWorkItem, type WorkItemObjectValidation, type WorkItemValidationReport } from '../src/core/work-item-validation.js';
import { fixtureTaskEnvelope, fixtureTaskPath } from './support/work-item-fixture-repository.js';

const execFileAsync = promisify(execFile);
const packageRoot = process.cwd();
const temporaryDirectories: string[] = [];
const WORK_ITEM_VALIDATION_RESPONSE_SCHEMA = 'sdlc-work-item-validation/v2/sdlc-work-item-validation.schema.json';
const PLAIN_REQUEST_TEXT = 'Plain request body.';
const NO_SCHEMA_MATCH = 'No registered reference schema matched the supplied reference.';

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function git(repositoryRoot: string, args: readonly string[]): Promise<void> {
  await execFileAsync('git', ['-C', repositoryRoot, ...args], { encoding: 'utf8' });
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** A minimal valid work-item v3 record generated in code; request.sha256 always matches the request text. */
function workItemRecord(root: string, workItemId: string, requestText: string = PLAIN_REQUEST_TEXT): Record<string, any> {
  return {
    schema: 'https://schemas.handschuh.dev/sdlc/work-item/v3',
    workItemId,
    status: 'planned',
    title: `Fixture ${workItemId}`,
    objective: `Fixture objective of ${workItemId}.`,
    repository: { root, authority: 'local' },
    context: {
      mergeTarget: { branch: 'master' },
      branch: { name: `${workItemId}-fixture`, created: false, rationale: 'Fixture context branch.' },
    },
    request: { source: 'conversation', text: requestText, sha256: sha256(requestText) },
    scope: [{ name: 'fixture-scope', description: `Fixture scope of ${workItemId}.`, reason: 'Fixture scope reason.' }],
    nonGoals: [{ name: 'fixture-non-goal', description: 'Fixture non-goal.', reason: 'Fixture non-goal reason.', forbiddenFileWrites: [], forbiddenFileReads: [] }],
    requirements: {
      items: [{
        id: `${workItemId}_REQ_001`,
        name: 'fixture-requirement',
        description: `Fixture requirement of ${workItemId}.`,
        reason: 'Fixture requirement reason.',
        acceptanceCriteria: [{ id: `${workItemId}_REQ_001_AC_001`, description: `Fixture acceptance criterion of ${workItemId}.` }],
      }],
    },
    stepsPath: `.docs/work-items/${workItemId}/steps/`,
    versionSuggestion: { impact: 'revision', rationale: 'Fixture rationale.', disclaimer: 'Fixture disclaimer.' },
  };
}

async function writeWorkItem(root: string, record: Record<string, any>): Promise<void> {
  const directory = join(root, '.docs', 'work-items', record.workItemId as string);
  await mkdir(join(directory, 'steps'), { recursive: true });
  await writeFile(join(directory, 'work-item.json'), `${JSON.stringify(record, null, 2)}\n`);
}

/**
 * FIX-REQUEST-TEXT-REPO: a temporary Git repository on master with qualified work items WI-0001 and WI-0002
 * (plain request text); each test writes WI-0003 and any task records it needs. No repository data is copied.
 */
async function createRequestTextRepository(): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sdlc-request-text-')));
  temporaryDirectories.push(root);
  await git(root, ['init', '--quiet', '--initial-branch=master']);
  await git(root, ['config', 'user.email', 'request-text-tests@example.invalid']);
  await git(root, ['config', 'user.name', 'request text tests']);
  for (const workItemId of ['WI-0001', 'WI-0002']) await writeWorkItem(root, workItemRecord(root, workItemId));
  await git(root, ['add', '--', '.']);
  await git(root, ['commit', '--quiet', '-m', 'fixture']);
  return root;
}

/** Write WI-0003 with the given request text; `mutate` adjusts the record before it is written. */
async function writeCandidate(root: string, requestText: string, mutate?: (record: Record<string, any>) => void): Promise<void> {
  const record = workItemRecord(root, 'WI-0003', requestText);
  mutate?.(record);
  await writeWorkItem(root, record);
}

async function validate(root: string, workItemId = 'WI-0003'): Promise<WorkItemValidationReport> {
  return validateWorkItem(root, workItemId, undefined, packageRoot);
}

function workItemObject(report: WorkItemValidationReport): WorkItemObjectValidation {
  const object = report.objects.find((candidate) => candidate.objectType === 'work-item');
  expect(object).toBeDefined();
  return object!;
}

function taskObject(report: WorkItemValidationReport): WorkItemObjectValidation {
  const object = report.objects.find((candidate) => candidate.objectType === 'task');
  expect(object).toBeDefined();
  return object!;
}

/** Every reference-like record the report carries at `$.request.text`, from any object. */
function requestTextEntries(report: WorkItemValidationReport): string[] {
  return [
    ...(report.references ?? []).filter((reference) => reference.path === '$.request.text').map((reference) => `references:${reference.value}`),
    ...(workItemObject(report).referenceFindings ?? []).filter((reference) => reference.path === '$.request.text').map((reference) => `referenceFindings:${reference.value}`),
    ...report.findings.filter((finding) => finding.includes('$.request.text')).map((finding) => `finding:${finding}`),
  ];
}

function counts(report: WorkItemValidationReport): Record<string, number | undefined> {
  return {
    referenceCount: report.referenceCount,
    validReferenceCount: report.validReferenceCount,
    invalidReferenceCount: report.invalidReferenceCount,
    unresolvedReferenceCount: report.unresolvedReferenceCount,
    pendingReferenceCount: report.pendingReferenceCount,
  };
}

function referencePaths(object: WorkItemObjectValidation, category?: string): string[] {
  return (object.referenceFindings ?? []).filter((reference) => category === undefined || reference.category === category).map((reference) => reference.path);
}

describe('work-item validation skips reference discovery in request text', { timeout: 60_000 }, () => {
  // SDLC-TEST-CASE: WI-0057-10000000_TC-HEADING-REQUEST-TEXT
  it('WI-0057-10000000_TC-HEADING-REQUEST-TEXT validates request text that begins with Markdown headings', async () => {
    const root = await createRequestTextRepository();
    for (const requestText of ['#', '## Details\n\nBody text.', '# Title', '#bogus WI-9999#nothing']) {
      await writeCandidate(root, requestText);
      const report = await validate(root);
      expect(report.findings, JSON.stringify(requestText)).toEqual([]);
      expect(report.valid, JSON.stringify(requestText)).toBe(true);
      expect(requestTextEntries(report), JSON.stringify(requestText)).toEqual([]);
    }
  });

  // SDLC-TEST-CASE: WI-0057-10000000_TC-REFERENCE-LIKE-REQUEST-TEXT
  it('WI-0057-10000000_TC-REFERENCE-LIKE-REQUEST-TEXT neither resolves nor counts reference-like request text', async () => {
    const root = await createRequestTextRepository();
    await writeCandidate(root, PLAIN_REQUEST_TEXT);
    const baseline = await validate(root);
    expect(baseline.valid).toBe(true);
    for (const requestText of ['WI-0001#work-item.json#requirement/WI-0001_REQ_001', 'WI-0099#work-item.json#requirement/WI-0099_REQ_001']) {
      await writeCandidate(root, requestText);
      const report = await validate(root);
      expect(report.findings, requestText).toEqual([]);
      expect(report.valid, requestText).toBe(true);
      expect(requestTextEntries(report), requestText).toEqual([]);
      expect(counts(report), requestText).toEqual(counts(baseline));
    }
  });

  // SDLC-TEST-CASE: WI-0057-10000000_TC-LEGACY-REQUEST-SHAPE
  it('WI-0057-10000000_TC-LEGACY-REQUEST-SHAPE validates a record with the WI-0043 request shape', async () => {
    const root = await createRequestTextRepository();
    await writeCandidate(root, '# Support work-item-request.md in sdlc work-item list results\n\n');
    const report = await validate(root);
    // Before the fix this record is invalid with one syntax finding at $.request.text: NO_SCHEMA_MATCH.
    expect(report.findings.filter((finding) => finding.includes(NO_SCHEMA_MATCH))).toEqual([]);
    expect(report.findings).toEqual([]);
    expect(report.valid).toBe(true);
    expect(report.referenceCount).toBe(0);
  });

  // SDLC-TEST-CASE: WI-0057-10000000_TC-OTHER-WORK-ITEM-FIELDS
  it('WI-0057-10000000_TC-OTHER-WORK-ITEM-FIELDS keeps reporting malformed references in other work-item fields', async () => {
    const root = await createRequestTextRepository();
    await writeCandidate(root, '## Details\n\nBody.', (record) => {
      record.scope[0].description = '#bogus-scope';
      record.requirements.items[0].acceptanceCriteria[0].description = '#bogus-ac';
    });
    const report = await validate(root);
    const object = workItemObject(report);
    expect(report.valid).toBe(false);
    expect(referencePaths(object, 'syntax').sort()).toEqual(['$.requirements.items[0].acceptanceCriteria[0].description', '$.scope[0].description']);
    expect(object.findings.some((finding) => finding.startsWith('$.scope[0].description:'))).toBe(true);
    expect(object.findings.some((finding) => finding.startsWith('$.requirements.items[0].acceptanceCriteria[0].description:'))).toBe(true);
    expect(requestTextEntries(report)).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0057-10000000_TC-OTHER-TEXT-PATHS
  it('WI-0057-10000000_TC-OTHER-TEXT-PATHS keeps reporting text keys at paths other than request text', async () => {
    const root = await createRequestTextRepository();
    await writeCandidate(root, '# Title', (record) => {
      record.notes = { text: '#bogus-notes' };
      record.scope[0].text = '#bogus-scope-text';
    });
    const report = await validate(root);
    const object = workItemObject(report);
    expect(report.valid).toBe(false);
    expect(referencePaths(object, 'syntax').sort()).toEqual(['$.notes.text', '$.scope[0].text']);
    expect(object.schemaFindings?.length).toBeGreaterThan(0);
    expect(requestTextEntries(report)).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0057-10000000_TC-TASK-FIELDS-UNCHANGED
  it('WI-0057-10000000_TC-TASK-FIELDS-UNCHANGED keeps reporting references in task records, including a task path equal to request text', async () => {
    const root = await createRequestTextRepository();
    await writeCandidate(root, '# Title');
    const task = { orderKey: '10000000', taskType: 'test-strategy' } as const;
    const envelope = fixtureTaskEnvelope('WI-0003', task) as Record<string, any>;
    envelope.request = { text: '#bogus-task-request' };
    envelope.task.intent = {
      inputs: [{ id: 'WI-0003-10000000_INPUT-001', kind: 'requirement', ref: '#bogus-input-ref', purpose: 'Fixture input.', required: true }],
      objectiveRefs: ['#bogus-objective-ref'],
    };
    await writeFile(join(root, fixtureTaskPath('WI-0003', task)), YAML.stringify(envelope));
    const report = await validate(root);
    const task0 = taskObject(report);
    expect(task0.valid).toBe(false);
    const unresolved = (task0.referenceFindings ?? []).filter((reference) => !reference.resolved).map((reference) => reference.path).sort();
    expect(unresolved).toEqual(['$.request.text', '$.task.intent.inputs[0].ref', '$.task.intent.objectiveRefs[0]']);
    expect((task0.referenceFindings ?? []).find((reference) => reference.path === '$.request.text')).toEqual(expect.objectContaining({ value: '#bogus-task-request', category: 'syntax', resolved: false }));
    expect(task0.findings.some((finding) => finding.startsWith('$.request.text:'))).toBe(true);
    expect(workItemObject(report).referenceFindings?.filter((reference) => reference.path === '$.request.text')).toEqual([]);
    expect(workItemObject(report).valid).toBe(true);
  });

  // SDLC-TEST-CASE: WI-0057-10000000_TC-DEPENDS-ON-UNCHANGED
  it('WI-0057-10000000_TC-DEPENDS-ON-UNCHANGED keeps resolving work-item dependsOn references', async () => {
    const root = await createRequestTextRepository();
    await writeCandidate(root, '## Details\n\nBody.', (record) => {
      record.dependsOn = ['WI-0001', 'WI-0099'];
    });
    const report = await validate(root);
    const dependsOn = (report.references ?? []).filter((reference) => reference.path.startsWith('$.dependsOn'));
    expect(dependsOn.map((reference) => [reference.path, reference.resolved])).toEqual([['$.dependsOn[0]', true], ['$.dependsOn[1]', false]]);
    expect(report.valid).toBe(false);
    expect(requestTextEntries(report)).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0057-10000000_TC-REQUEST-FILE-IGNORED
  it('WI-0057-10000000_TC-REQUEST-FILE-IGNORED ignores work-item-request.md content during validation', async () => {
    const root = await createRequestTextRepository();
    const requestFile = join(root, '.docs', 'work-items', 'WI-0001', 'work-item-request.md');
    const absent = await validate(root, 'WI-0001');
    await writeFile(requestFile, '# Fixture\n\nPlain body.\n');
    const wellFormed = await validate(root, 'WI-0001');
    await writeFile(requestFile, 'no heading here\n#bogus\nWI-9999#nothing\nsdlc://missing\n');
    const referenceLike = await validate(root, 'WI-0001');
    expect(absent.valid).toBe(true);
    expect(wellFormed).toEqual(absent);
    expect(referenceLike).toEqual(absent);
  });

  // SDLC-TEST-CASE: WI-0057-10000000_TC-SKILL-GUIDANCE
  it('WI-0057-10000000_TC-SKILL-GUIDANCE documents the request-text exemption in the SKILL.md references section', async () => {
    // The strategy classifies this case as inspection; this check only guards that the key phrases stay present.
    const skill = await readFile(join(packageRoot, 'SKILL.md'), 'utf8');
    const start = skill.indexOf('### Dependencies, references, and ordering');
    const section = skill.slice(start, skill.indexOf('## 6. Task processing', start));
    expect(start).toBeGreaterThan(-1);
    expect(section).toContain('`$.request.text`');
    expect(section).toContain('`work-item-request.md`');
    expect(section).toMatch(/does not discover or\s+resolve references/u);
    expect(section).toMatch(/verbatim, including a leading\s+(?:Markdown )?heading/u);
  });

  // SDLC-TEST-CASE: WI-0057-10000000_TC-OUTPUT-SCHEMA
  it('WI-0057-10000000_TC-OUTPUT-SCHEMA keeps validation reports conformant with sdlc-work-item-validation/v2', async () => {
    const root = await createRequestTextRepository();
    const reports: Array<readonly [string, WorkItemValidationReport]> = [];
    await writeCandidate(root, '## Details\n\nBody.');
    reports.push(['heading-request-text', await validate(root)]);
    await writeCandidate(root, 'WI-0001#work-item.json#requirement/WI-0001_REQ_001');
    reports.push(['resolvable-request-text', await validate(root)]);
    await writeCandidate(root, '# Title', (record) => {
      record.scope[0].description = '#bogus-scope';
    });
    reports.push(['invalid-scope-description', await validate(root)]);
    expect(reports.map(([, report]) => report.valid)).toEqual([true, true, false]);
    for (const [name, report] of reports) {
      await expect(validateAgainstSchema(WORK_ITEM_VALIDATION_RESPONSE_SCHEMA, report), name).resolves.toEqual([]);
    }
  });
});
