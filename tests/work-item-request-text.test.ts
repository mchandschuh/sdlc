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
import { existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { vi } from 'vitest';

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

/** The schema-validate executable that src/core/work-item-validation.ts selects, used to run the CLI as the oracle. */
function schemaValidateExecutable(): string {
  if (process.env.SDLC_SCHEMA_VALIDATE) return process.env.SDLC_SCHEMA_VALIDATE;
  const local = '/home/michael/.cline/skills/sdlc/node_modules/.bin/schema-validate';
  return existsSync(local) ? local : 'schema-validate';
}

async function temporaryDirectory(prefix: string): Promise<string> {
  const directory = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  temporaryDirectories.push(directory);
  return directory;
}

/**
 * Run the schema-validate CLI on one document as validateDocument runs it (HOME beside the document, no
 * SDLC_CONFIG) and return its exit code and trimmed standard output plus standard error.
 */
async function schemaValidateCli(schemasDirectory: string, schemaPath: string, documentPath: string, cwd: string): Promise<{ readonly exitCode: number; readonly output: string }> {
  const environment: NodeJS.ProcessEnv = { ...process.env, HOME: join(dirname(documentPath), '.schema-validate-home') };
  delete environment.SDLC_CONFIG;
  try {
    const result = await execFileAsync(schemaValidateExecutable(), ['--root', schemasDirectory, '--schema', join(schemasDirectory, schemaPath), '--document', documentPath], { cwd, env: environment, encoding: 'utf8' });
    return { exitCode: 0, output: `${result.stdout}${result.stderr}`.trim() };
  } catch (error) {
    const result = error as { code?: number; stdout?: string; stderr?: string };
    return { exitCode: typeof result.code === 'number' ? result.code : -1, output: `${result.stdout ?? ''}${result.stderr ?? ''}`.trim() };
  }
}

/** Write a value as a JSON document in a new temporary directory, as the validator writes its documents. */
async function writeJsonDocument(name: string, value: unknown): Promise<string> {
  const path = join(await temporaryDirectory('sdlc-validator-oracle-'), name);
  await writeFile(path, JSON.stringify(value, null, 2));
  return path;
}

/** Replace the document path on the FAIL line, the only text allowed to differ between two validator runs. */
function normalizeFailLine(text: string): string {
  return text.replace(/^FAIL .*$/mu, 'FAIL <document>');
}

/**
 * Count every schema-validate process started while `action` runs, however the validator is located: a
 * NODE_OPTIONS preload logs each Node process whose script is named schema-validate*, so a process started
 * through SDLC_SCHEMA_VALIDATE, the fixed path, PATH, or by a test itself is counted.
 */
async function countValidatorProcesses<T>(action: () => Promise<T>): Promise<{ readonly result: T; readonly count: number }> {
  const directory = await temporaryDirectory('sdlc-validator-count-');
  const log = join(directory, 'validator-processes.log');
  const preload = join(directory, 'count-validator.cjs');
  await writeFile(log, '');
  await writeFile(preload, [
    "const { appendFileSync, realpathSync } = require('node:fs');",
    "const { basename } = require('node:path');",
    'const script = process.argv[1];',
    'let real = script;',
    'try { real = script ? realpathSync(script) : script; } catch {}',
    "if (script && [script, real].some((path) => basename(path).startsWith('schema-validate'))) {",
    `  appendFileSync(${JSON.stringify(log)}, String(process.pid) + '\\n');`,
    '}',
    '',
  ].join('\n'));
  const previous = process.env.NODE_OPTIONS;
  process.env.NODE_OPTIONS = `${previous ?? ''} --require ${preload}`.trim();
  try {
    const result = await action();
    const count = (await readFile(log, 'utf8')).split('\n').filter((line) => line.length > 0).length;
    return { result, count };
  } finally {
    if (previous === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = previous;
  }
}

/** FIX-SCHEMA-ROOTS: a temporary package-like root whose schemas/ holds a fixture schema and the item schema it references. */
async function writeSchemaRoot(itemSchema: Record<string, unknown>): Promise<string> {
  const root = await temporaryDirectory('sdlc-schema-root-');
  const directory = join(root, 'schemas', 'wi-0087', 'v1');
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'fixture.schema.json'), JSON.stringify({
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: 'https://schemas.example.invalid/wi-0087/fixture/v1',
    type: 'object',
    required: ['item'],
    properties: { item: { $ref: 'https://schemas.example.invalid/wi-0087/item/v1' } },
  }, null, 2));
  await writeFile(join(directory, 'item.schema.json'), JSON.stringify({
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: 'https://schemas.example.invalid/wi-0087/item/v1',
    ...itemSchema,
  }, null, 2));
  return root;
}

const WORK_ITEM_V3_SCHEMA = 'work-item/v3/work-item.schema.json';
const TASK_ENVELOPE_SCHEMA = 'sdlc-task-envelope/v1/sdlc-task-envelope.schema.json';
const FIXTURE_SCHEMA = 'wi-0087/v1/fixture.schema.json';

describe('WI-0087 schema validation without one schema-validate process per document', { timeout: 60_000 }, () => {
  // SDLC-TEST-CASE: WI-0087-10000000_TC-WORK-ITEM-FEWER-PROCESSES
  it('WI-0087-10000000_TC-WORK-ITEM-FEWER-PROCESSES validates a work item with two tasks with fewer schema-validate processes than documents', async () => {
    const root = await createRequestTextRepository();
    await writeCandidate(root, PLAIN_REQUEST_TEXT);
    for (const task of [{ orderKey: '10000000', taskType: 'test-strategy' }, { orderKey: '20000000', taskType: 'implementation' }] as const) {
      await writeFile(join(root, fixtureTaskPath('WI-0003', task)), YAML.stringify(fixtureTaskEnvelope('WI-0003', task)));
    }
    const controlDocument = await writeJsonDocument('work-item.json', workItemRecord(root, 'WI-0003'));
    const control = await countValidatorProcesses(() => schemaValidateCli(join(packageRoot, 'schemas'), WORK_ITEM_V3_SCHEMA, controlDocument, root));
    expect(control.result).toEqual({ exitCode: 0, output: `PASS ${controlDocument}` });
    expect(control.count).toBe(1);
    // Five documents: the record, and each task's envelope and payload. Unchanged code starts one process for each.
    const { result: report, count } = await countValidatorProcesses(() => validate(root));
    expect(count).toBeLessThan(5);
    expect(report.objects.map((object) => object.objectType).sort()).toEqual(['task', 'task', 'work-item']);
    expect(report.objects.filter((object) => object.objectType === 'task').map((object) => object.taskUid).sort()).toEqual(['WI-0003-10000000', 'WI-0003-20000000']);
  });

  // SDLC-TEST-CASE: WI-0087-10000000_TC-AGAINST-SCHEMA-FEWER-PROCESSES
  it('WI-0087-10000000_TC-AGAINST-SCHEMA-FEWER-PROCESSES checks three documents with validateAgainstSchema with fewer schema-validate processes than calls', async () => {
    const root = await temporaryDirectory('sdlc-against-schema-');
    const controlDocument = await writeJsonDocument('work-item.json', workItemRecord(root, 'WI-0001'));
    const control = await countValidatorProcesses(() => schemaValidateCli(join(packageRoot, 'schemas'), WORK_ITEM_V3_SCHEMA, controlDocument, root));
    expect(control.result.exitCode).toBe(0);
    expect(control.count).toBe(1);
    const { result, count } = await countValidatorProcesses(async () => {
      const results: string[][] = [];
      for (const workItemId of ['WI-0001', 'WI-0002', 'WI-0003']) results.push(await validateAgainstSchema(WORK_ITEM_V3_SCHEMA, workItemRecord(root, workItemId)));
      return results;
    });
    expect(result).toEqual([[], [], []]);
    expect(count).toBeLessThan(3);
  });

  // SDLC-TEST-CASE: WI-0087-10000000_TC-AGAINST-SCHEMA-FINDINGS-IDENTICAL
  it('WI-0087-10000000_TC-AGAINST-SCHEMA-FINDINGS-IDENTICAL returns the schema-validate CLI text from validateAgainstSchema, across two schema roots and for a missing validator', async () => {
    const scratch = await temporaryDirectory('sdlc-against-schema-cwd-');
    const conforming = workItemRecord(scratch, 'WI-0001');
    const nonconforming = { ...workItemRecord(scratch, 'WI-0002'), status: 'bogus-status', bogusProperty: true } as Record<string, unknown>;
    delete nonconforming.title;
    const packageSchemas = join(packageRoot, 'schemas');
    const conformingCli = await schemaValidateCli(packageSchemas, WORK_ITEM_V3_SCHEMA, await writeJsonDocument('document.json', conforming), scratch);
    const nonconformingCli = await schemaValidateCli(packageSchemas, WORK_ITEM_V3_SCHEMA, await writeJsonDocument('document.json', nonconforming), scratch);
    expect(conformingCli.exitCode).toBe(0);
    expect(nonconformingCli.exitCode).toBe(1);
    expect(nonconformingCli.output).toMatch(/^FAIL /u);
    await expect(validateAgainstSchema(WORK_ITEM_V3_SCHEMA, conforming)).resolves.toEqual([]);
    const nonconformingResult = await validateAgainstSchema(WORK_ITEM_V3_SCHEMA, nonconforming);
    expect(nonconformingResult.map(normalizeFailLine)).toEqual([normalizeFailLine(nonconformingCli.output)]);

    // Two roots hold different schemas with the same identifiers at the same path.
    const rootA = await writeSchemaRoot({ type: 'object', required: ['name'], properties: { name: { type: 'string' } } });
    const rootB = await writeSchemaRoot({ type: 'object', required: ['count'], properties: { count: { type: 'integer' } }, additionalProperties: false });
    const document = { item: { name: 5 } };
    const cliA = await schemaValidateCli(join(rootA, 'schemas'), FIXTURE_SCHEMA, await writeJsonDocument('document.json', document), scratch);
    const cliB = await schemaValidateCli(join(rootB, 'schemas'), FIXTURE_SCHEMA, await writeJsonDocument('document.json', document), scratch);
    expect([cliA.exitCode, cliB.exitCode]).toEqual([1, 1]);
    expect(normalizeFailLine(cliA.output)).not.toEqual(normalizeFailLine(cliB.output));
    const results: Array<readonly [string, string[]]> = [];
    for (const root of [rootA, rootB, rootB, rootA]) results.push([root, await validateAgainstSchema(FIXTURE_SCHEMA, document, root)]);
    for (const [root, result] of results) {
      expect(result.map(normalizeFailLine), root).toEqual([normalizeFailLine(root === rootA ? cliA.output : cliB.output)]);
    }

    // A validator that does not exist yields the unchanged generic finding.
    const previous = process.env.SDLC_SCHEMA_VALIDATE;
    process.env.SDLC_SCHEMA_VALIDATE = join(scratch, 'missing', 'schema-validate');
    try {
      await expect(validateAgainstSchema(FIXTURE_SCHEMA, document, rootA)).resolves.toEqual([`Schema validation failed: ${FIXTURE_SCHEMA}`]);
    } finally {
      if (previous === undefined) delete process.env.SDLC_SCHEMA_VALIDATE;
      else process.env.SDLC_SCHEMA_VALIDATE = previous;
    }
  });

  // SDLC-TEST-CASE: WI-0087-10000000_TC-WORK-ITEM-FINDINGS-IDENTICAL
  it('WI-0087-10000000_TC-WORK-ITEM-FINDINGS-IDENTICAL keeps the schema findings of validateWorkItem equal to the schema-validate CLI output', async () => {
    const root = await createRequestTextRepository();
    await writeCandidate(root, PLAIN_REQUEST_TEXT, (record) => {
      record.status = 'bogus-status';
      record.bogusRecordProperty = true;
    });
    const task = { orderKey: '10000000', taskType: 'test-strategy' } as const;
    const taskPath = fixtureTaskPath('WI-0003', task);
    const envelope = fixtureTaskEnvelope('WI-0003', task) as Record<string, any>;
    envelope.bogusEnvelopeProperty = true;
    delete envelope.title;
    await writeFile(join(root, taskPath), YAML.stringify(envelope));
    const report = await validate(root);

    const packageSchemas = join(packageRoot, 'schemas');
    const recordPath = '.docs/work-items/WI-0003/work-item.json';
    const record = JSON.parse(await readFile(join(root, recordPath), 'utf8')) as unknown;
    const recordCli = await schemaValidateCli(packageSchemas, WORK_ITEM_V3_SCHEMA, await writeJsonDocument('work-item.json', record), root);
    const envelopeCli = await schemaValidateCli(packageSchemas, TASK_ENVELOPE_SCHEMA, await writeJsonDocument('WI-0003-10000000.envelope.json', YAML.parse(await readFile(join(root, taskPath), 'utf8'))), root);
    expect([recordCli.exitCode, envelopeCli.exitCode]).toEqual([1, 1]);

    const recordObject = workItemObject(report);
    const taskObject0 = taskObject(report);
    expect(recordObject.valid).toBe(false);
    expect(taskObject0.valid).toBe(false);
    expect(recordObject.findings.map(normalizeFailLine)).toContain(
      `${normalizeFailLine(recordCli.output)}\nRemediation: Fix the object at ${recordPath} so it conforms to schemas/${WORK_ITEM_V3_SCHEMA}, then rerun validation.`,
    );
    expect(taskObject0.findings.map(normalizeFailLine)).toContain(
      `${normalizeFailLine(envelopeCli.output)}\nRemediation: Fix the object at ${taskPath} so it conforms to sdlc-task-test-strategy/v1/sdlc-task-test-strategy.schema.json, then rerun validation.`,
    );
  });

  // SDLC-TEST-CASE: WI-0087-10000000_TC-VALIDATOR-OUTPUT-CAPTURED
  it('WI-0087-10000000_TC-VALIDATOR-OUTPUT-CAPTURED keeps the validator console output inside the finding and off the console', async () => {
    const scratch = await temporaryDirectory('sdlc-validator-output-');
    const root = await writeSchemaRoot({ type: 'object', required: ['name'], properties: { name: { type: 'string' }, startedAt: { type: 'string', format: 'date-time' } } });
    const conforming = { item: { name: 'fixture', startedAt: '2026-01-01T00:00:00Z' } };
    const nonconforming = { item: { name: 5 } };
    const conformingCli = await schemaValidateCli(join(root, 'schemas'), FIXTURE_SCHEMA, await writeJsonDocument('document.json', conforming), scratch);
    const nonconformingCli = await schemaValidateCli(join(root, 'schemas'), FIXTURE_SCHEMA, await writeJsonDocument('document.json', nonconforming), scratch);
    expect(conformingCli.exitCode).toBe(0);
    expect(nonconformingCli.exitCode).toBe(1);
    expect(nonconformingCli.output).toMatch(/^unknown format "date-time" ignored/u);
    const spies = (['log', 'info', 'debug', 'warn', 'error'] as const).map((method) => vi.spyOn(console, method));
    let results: string[][];
    try {
      results = [await validateAgainstSchema(FIXTURE_SCHEMA, conforming, root), await validateAgainstSchema(FIXTURE_SCHEMA, nonconforming, root)];
      expect(spies.flatMap((spy) => spy.mock.calls)).toEqual([]);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    expect(results[0]).toEqual([]);
    expect(results[1].map(normalizeFailLine)).toEqual([normalizeFailLine(nonconformingCli.output)]);
  });
});

const REGISTRY_VARIABLES = ['HOME', 'SDLC_CONFIG', 'SDLC_SCHEMA_VALIDATE'] as const;
type RegistryVariable = (typeof REGISTRY_VARIABLES)[number];
type RegistryEnvironment = Readonly<Record<RegistryVariable, string | undefined>>;
const DELIVERY_SCHEMA = 'sdlc-task-delivery/v1/sdlc-task-delivery.schema.json';
const DELIVERY_TASK = { orderKey: '10000000', taskType: 'delivery' } as const;
const DUPLICATE_IDENTIFIER = 'Duplicate local schema identifier';

function registryEnvironment(): RegistryEnvironment {
  return { HOME: process.env.HOME, SDLC_CONFIG: process.env.SDLC_CONFIG, SDLC_SCHEMA_VALIDATE: process.env.SDLC_SCHEMA_VALIDATE };
}

/** Run `action` with HOME, SDLC_CONFIG, and SDLC_SCHEMA_VALIDATE set as given (undefined unsets), restoring all three afterwards. */
async function withRegistryEnvironment<T>(values: RegistryEnvironment, action: () => Promise<T>): Promise<T> {
  const previous = registryEnvironment();
  const apply = (environment: RegistryEnvironment): void => {
    for (const name of REGISTRY_VARIABLES) {
      if (environment[name] === undefined) delete process.env[name];
      else process.env[name] = environment[name];
    }
  };
  apply(values);
  try {
    return await action();
  } finally {
    apply(previous);
  }
}

/**
 * FIX-COLLIDING-REGISTRY: a caller HOME whose `.schema-validate/config.json`, and an SDLC_CONFIG directory whose
 * `config.json`, list two schema roots: a second writeSchemaRoot root, whose fixture schemas have the `$id`s of every
 * writeSchemaRoot root, and a root holding a copy of a package schema that sdlc-task-delivery/v1 references.
 */
async function writeCollidingRegistry(itemSchema: Record<string, unknown>): Promise<{ readonly home: string; readonly sdlcConfig: string }> {
  const fixtureCopy = await writeSchemaRoot(itemSchema);
  const packageCopy = await temporaryDirectory('sdlc-colliding-package-');
  await mkdir(join(packageCopy, 'schemas', 'copy'), { recursive: true });
  const deliveryType = await readFile(join(packageRoot, 'schemas', 'sdlc-task-delivery', 'v1', 'sdlc-delivery-type.schema.json'), 'utf8');
  await writeFile(join(packageCopy, 'schemas', 'copy', 'sdlc-delivery-type.schema.json'), deliveryType);
  const configuration = `${JSON.stringify({ schemaRegistry: { directories: [join(fixtureCopy, 'schemas'), join(packageCopy, 'schemas')] } }, null, 2)}\n`;
  const home = await temporaryDirectory('sdlc-caller-home-');
  await mkdir(join(home, '.schema-validate'));
  await writeFile(join(home, '.schema-validate', 'config.json'), configuration);
  const sdlcConfig = await temporaryDirectory('sdlc-caller-sdlc-config-');
  await writeFile(join(sdlcConfig, 'config.json'), configuration);
  return { home, sdlcConfig };
}

/** FIX-VALIDATOR-WRAPPER: a shell script that logs its `--document` argument and runs the real schema-validate CLI. */
async function writeValidatorWrapper(): Promise<{ readonly path: string; readonly log: string }> {
  const directory = await temporaryDirectory('sdlc-validator-wrapper-');
  const path = join(directory, 'validator-wrapper.sh');
  const log = join(directory, 'wrapper-runs.log');
  await writeFile(log, '');
  await writeFile(path, [
    '#!/bin/sh',
    'document=',
    'previous=',
    'for argument in "$@"; do',
    '  if [ "$previous" = "--document" ]; then document=$argument; fi',
    '  previous=$argument',
    'done',
    `printf '%s\\n' "$document" >> ${JSON.stringify(log)}`,
    `exec ${JSON.stringify(schemaValidateExecutable())} "$@"`,
    '',
  ].join('\n'), { mode: 0o755 });
  return { path, log };
}

/** The schema-validate CLI run with the caller's HOME or SDLC_CONFIG, as a validator that does not redirect them would run. */
async function callerSchemaValidateCli(schemasDirectory: string, schemaPath: string, documentPath: string, cwd: string, caller: RegistryEnvironment): Promise<string> {
  const environment: NodeJS.ProcessEnv = { ...process.env, HOME: caller.HOME };
  if (caller.SDLC_CONFIG === undefined) delete environment.SDLC_CONFIG;
  else environment.SDLC_CONFIG = caller.SDLC_CONFIG;
  try {
    const result = await execFileAsync(schemaValidateExecutable(), ['--root', schemasDirectory, '--schema', join(schemasDirectory, schemaPath), '--document', documentPath], { cwd, env: environment, encoding: 'utf8' });
    return `${result.stdout}${result.stderr}`.trim();
  } catch (error) {
    const result = error as { stdout?: string; stderr?: string };
    return `${result.stdout ?? ''}${result.stderr ?? ''}`.trim();
  }
}

/** Replace every temporary document path on a FAIL line, the only text allowed to differ between two validation runs. */
function maskDocumentPaths<T>(value: T): T {
  return JSON.parse(JSON.stringify(value).replace(/FAIL [^\s"\\]+/gu, 'FAIL <document>')) as T;
}

/**
 * Validate with validateAgainstSchema and validateWorkItem once with the suite's isolated HOME and no SDLC_CONFIG,
 * and once with `variable` naming the caller registry of FIX-COLLIDING-REGISTRY, on the route `route` selects.
 */
async function expectCallerRegistryIgnored(variable: 'HOME' | 'SDLC_CONFIG', route: 'in-process' | 'wrapper'): Promise<void> {
  const before = registryEnvironment();
  const scratch = await temporaryDirectory('sdlc-registry-redirect-');
  const itemSchema = { type: 'object', required: ['name'], properties: { name: { type: 'string' } } };
  const schemaRoot = await writeSchemaRoot(itemSchema);
  const document = { item: { name: 5 } };
  const registry = await writeCollidingRegistry(itemSchema);
  const root = await createRequestTextRepository();
  await writeCandidate(root, PLAIN_REQUEST_TEXT);
  const envelope = fixtureTaskEnvelope('WI-0003', DELIVERY_TASK) as Record<string, any>;
  await writeFile(join(root, fixtureTaskPath('WI-0003', DELIVERY_TASK)), YAML.stringify(envelope));
  const wrapper = route === 'wrapper' ? await writeValidatorWrapper() : undefined;
  const isolated: RegistryEnvironment = { HOME: before.HOME, SDLC_CONFIG: undefined, SDLC_SCHEMA_VALIDATE: wrapper?.path };
  const caller: RegistryEnvironment = { ...isolated, [variable]: variable === 'HOME' ? registry.home : registry.sdlcConfig };
  const run = async (environment: RegistryEnvironment) => {
    const wrapperRunsBefore = wrapper ? (await readFile(wrapper.log, 'utf8')).split('\n').filter((line) => line.length > 0).length : 0;
    const { result, count } = await countValidatorProcesses(() => withRegistryEnvironment(environment, async () => ({
      againstSchema: await validateAgainstSchema(FIXTURE_SCHEMA, document, schemaRoot),
      workItem: await validate(root),
    })));
    const wrapperRuns = wrapper ? (await readFile(wrapper.log, 'utf8')).split('\n').filter((line) => line.length > 0).slice(wrapperRunsBefore) : [];
    return { ...result, count, wrapperRuns };
  };

  const withoutRegistry = await run(isolated);
  const withRegistry = await run(caller);

  // The registry changes the findings of a validator that reads it, for a document each function validates.
  const controls = {
    againstSchema: await callerSchemaValidateCli(join(schemaRoot, 'schemas'), FIXTURE_SCHEMA, await writeJsonDocument('document.json', document), scratch, caller),
    workItem: await callerSchemaValidateCli(join(packageRoot, 'schemas'), DELIVERY_SCHEMA, await writeJsonDocument('WI-0003-10000000.payload.json', { status: envelope.task.status, intent: envelope.task.intent, result: envelope.task.result }), root, caller),
  };
  expect(controls.againstSchema).toContain(DUPLICATE_IDENTIFIER);
  expect(controls.workItem).toContain(DUPLICATE_IDENTIFIER);

  // Without the registry, both functions report the real findings.
  expect(withoutRegistry.againstSchema).toHaveLength(1);
  expect(withoutRegistry.againstSchema[0]).toMatch(/^FAIL /u);
  expect(withoutRegistry.againstSchema[0]).not.toContain(DUPLICATE_IDENTIFIER);
  const deliveryObject = withoutRegistry.workItem.objects.find((object) => object.taskUid === 'WI-0003-10000000');
  expect(deliveryObject?.findings.length).toBeGreaterThan(0);
  expect(JSON.stringify(withoutRegistry.workItem)).not.toContain(DUPLICATE_IDENTIFIER);

  // With the caller registry, the findings are the same.
  expect(withRegistry.againstSchema.map(normalizeFailLine)).toEqual(withoutRegistry.againstSchema.map(normalizeFailLine));
  expect(maskDocumentPaths(withRegistry.workItem)).toEqual(maskDocumentPaths(withoutRegistry.workItem));

  // Four documents: the validateAgainstSchema document, and the record, envelope, and payload of validateWorkItem.
  for (const phase of [withoutRegistry, withRegistry]) {
    if (route === 'in-process') {
      expect(phase.count).toBeLessThan(4);
      expect(phase.wrapperRuns).toEqual([]);
    } else {
      expect(phase.wrapperRuns.map((path) => path.split('/').pop())).toEqual(['document.json', 'work-item.json', 'WI-0003-10000000.envelope.json', 'WI-0003-10000000.payload.json']);
      expect(phase.count).toBe(4);
    }
  }
  expect(registryEnvironment()).toEqual(before);
}

describe('WI-0129 schema validation ignores the caller registry in HOME and SDLC_CONFIG', { timeout: 120_000 }, () => {
  // SDLC-TEST-CASE: WI-0129-10000000_TC-HOME-IN-PROCESS
  it('WI-0129-10000000_TC-HOME-IN-PROCESS keeps in-process findings unchanged with a caller HOME registry that holds a colliding schema identifier', async () => {
    await expectCallerRegistryIgnored('HOME', 'in-process');
  });

  // SDLC-TEST-CASE: WI-0129-10000000_TC-SDLC-CONFIG-IN-PROCESS
  it('WI-0129-10000000_TC-SDLC-CONFIG-IN-PROCESS keeps in-process findings unchanged with a caller SDLC_CONFIG registry that holds a colliding schema identifier', async () => {
    await expectCallerRegistryIgnored('SDLC_CONFIG', 'in-process');
  });

  // SDLC-TEST-CASE: WI-0129-10000000_TC-HOME-WRAPPER
  it('WI-0129-10000000_TC-HOME-WRAPPER keeps findings unchanged on the process route with a caller HOME registry that holds a colliding schema identifier', async () => {
    await expectCallerRegistryIgnored('HOME', 'wrapper');
  });

  // SDLC-TEST-CASE: WI-0129-10000000_TC-SDLC-CONFIG-WRAPPER
  it('WI-0129-10000000_TC-SDLC-CONFIG-WRAPPER keeps findings unchanged on the process route with a caller SDLC_CONFIG registry that holds a colliding schema identifier', async () => {
    await expectCallerRegistryIgnored('SDLC_CONFIG', 'wrapper');
  });
});
