/**
 * WI-0109: the task-review/v1 review result no longer requires `reproducibility`, whose four digests no sdlc
 * command computes. These tests validate review results in a temporary repository holding the stored
 * WI-0082 fixture (a completed work item whose review record carries the four all-zero digests that existing
 * records hold), and read the review schema's required lists, examples and descriptions.
 *
 * WI-0180: the review result's execution receipt no longer requires `startedAt` and `finishedAt`. The same
 * fixture, whose receipt carries both timestamps as existing records do, is validated with the receipt varied,
 * and the work-item and task schemas are scanned for the two fields.
 */
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import YAML from 'yaml';
import { validateWorkItem, type WorkItemValidationReport } from '../src/core/work-item-validation.js';
import { copyStoredWorkItemFixture } from './support/work-item-fixture-repository.js';

const execFileAsync = promisify(execFile);
const packageRoot = resolve(import.meta.dirname, '..');
const schemaPath = join(packageRoot, 'schemas', 'sdlc-task-review', 'v1', 'sdlc-task-review.schema.json');
const temporaryDirectories: string[] = [];

const FIXTURE_WORK_ITEM = 'WI-0082';
const REVIEW_TASK_PATH = `.docs/work-items/${FIXTURE_WORK_ITEM}/steps/WI-0082-30000000-review.yaml`;
const ZERO_DIGEST = `sha256:${'0'.repeat(64)}`;
const DIGEST_FIELDS = ['policyDigest', 'renderedPromptDigest', 'agentConfigurationDigest', 'executionReceiptDigest'] as const;
/** The review-result fields that stay required: every field of the result except `reproducibility`. */
const REQUIRED_RESULT_FIELDS = ['status', 'decision', 'summary', 'actor', 'criteriaEvaluations', 'findings', 'evidence', 'limitations', 'nonClaims', 'executionReceipt'];
const RESULT_REQUIRED_STATUSES = ['awaiting-decision', 'reviewed', 'complete'] as const;

type JsonObject = Record<string, any>;

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function git(root: string, args: readonly string[]): Promise<void> {
  await execFileAsync('git', ['-C', root, ...args], { encoding: 'utf8' });
}

/**
 * FIX-REVIEW-REPO: a temporary Git repository with one commit on master holding the stored WI-0082 fixture, a
 * complete work item whose records validate unchanged; its review task is complete and its result carries the
 * four all-zero digests.
 */
async function createReviewRepository(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'sdlc-task-review-schema-'));
  temporaryDirectories.push(root);
  await git(root, ['init', '--quiet', '--initial-branch=master']);
  await git(root, ['config', 'user.email', 'task-review-schema-tests@example.invalid']);
  await git(root, ['config', 'user.name', 'task review schema tests']);
  await copyStoredWorkItemFixture(root, FIXTURE_WORK_ITEM);
  await git(root, ['add', '--', '.docs']);
  await git(root, ['commit', '--quiet', '-m', 'fixture']);
  return root;
}

async function readReviewTask(root: string): Promise<JsonObject> {
  return YAML.parse(await readFile(join(root, REVIEW_TASK_PATH), 'utf8')) as JsonObject;
}

/** Set the fixture review task's status and change its result with `edit`. */
async function setReviewTask(root: string, status: string, edit: (result: JsonObject) => void): Promise<JsonObject> {
  const envelope = await readReviewTask(root);
  envelope.task.status = status;
  edit(envelope.task.result as JsonObject);
  await writeFile(join(root, REVIEW_TASK_PATH), YAML.stringify(envelope));
  return envelope.task.result as JsonObject;
}

async function validate(root: string): Promise<WorkItemValidationReport> {
  return validateWorkItem(root, FIXTURE_WORK_ITEM, undefined, packageRoot);
}

/** Every finding of the report, at work-item level and on each validated object. */
function allFindings(report: WorkItemValidationReport): string[] {
  return [...report.findings, ...report.objects.flatMap((object) => object.findings)];
}

async function reviewSchema(): Promise<JsonObject> {
  return JSON.parse(await readFile(schemaPath, 'utf8')) as JsonObject;
}

describe('task-review/v1 reproducibility digests (WI-0109)', { timeout: 120_000 }, () => {
  // SDLC-TEST-CASE: WI-0109-10000000_TC-RESULT-WITHOUT-REPRODUCIBILITY
  it('WI-0109-10000000_TC-RESULT-WITHOUT-REPRODUCIBILITY accepts a review result without reproducibility in awaiting-decision, reviewed and complete', async () => {
    const root = await createReviewRepository();
    for (const status of RESULT_REQUIRED_STATUSES) {
      const result = await setReviewTask(root, status, (value) => {
        delete value.reproducibility;
      });
      expect(Object.keys(result), status).not.toContain('reproducibility');
      for (const field of REQUIRED_RESULT_FIELDS) expect(Object.keys(result), `${status} keeps ${field}`).toContain(field);
      const report = await validate(root);
      expect(allFindings(report), status).toEqual([]);
      expect(report.valid, status).toBe(true);
    }
  });

  // SDLC-TEST-CASE: WI-0109-10000000_TC-ZERO-DIGEST-RECORD-VALID
  it('WI-0109-10000000_TC-ZERO-DIGEST-RECORD-VALID keeps a complete review result with the four all-zero digests valid', async () => {
    const root = await createReviewRepository();
    const envelope = await readReviewTask(root);
    expect(envelope.task.status).toBe('complete');
    // The fixture record has the form existing review records have: all four digests are placeholders.
    expect(envelope.task.result.reproducibility).toEqual(Object.fromEntries(DIGEST_FIELDS.map((field) => [field, ZERO_DIGEST])));
    const report = await validate(root);
    expect(allFindings(report)).toEqual([]);
    expect(report.valid).toBe(true);
  });

  // SDLC-TEST-CASE: WI-0109-10000000_TC-OTHER-FIELD-STILL-REQUIRED
  it('WI-0109-10000000_TC-OTHER-FIELD-STILL-REQUIRED still rejects a complete review result without executionReceipt', async () => {
    const root = await createReviewRepository();
    await setReviewTask(root, 'complete', (value) => {
      delete value.reproducibility;
      delete value.executionReceipt;
    });
    const report = await validate(root);
    const findings = allFindings(report);
    expect(report.valid).toBe(false);
    expect(findings.some((finding) => finding.includes('executionReceipt'))).toBe(true);
    expect(findings.filter((finding) => finding.includes('reproducibility'))).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0109-10000000_TC-REQUIRED-LISTS
  it('WI-0109-10000000_TC-REQUIRED-LISTS removes only reproducibility from the review result required lists', async () => {
    const schema = await reviewSchema();
    expect(new Set(schema.$defs.ReviewResult.required)).toEqual(new Set(REQUIRED_RESULT_FIELDS));
    expect(schema.$defs.ReviewResult.required).toHaveLength(REQUIRED_RESULT_FIELDS.length);
    expect(Object.keys(schema.$defs.ReviewResult.properties)).toContain('reproducibility');
    expect(schema.$defs.Reproducibility).toBeDefined();
    const statuses = schema['x-sdlc-task-lifecycle'].statuses as Record<string, JsonObject>;
    const requiredPaths = REQUIRED_RESULT_FIELDS.map((field) => `/result/${field}`);
    for (const status of RESULT_REQUIRED_STATUSES) {
      expect(new Set(statuses[status].requiredResultPaths), `${status} requiredResultPaths`).toEqual(new Set(requiredPaths));
      expect(statuses[status].requiredResultPaths, `${status} requiredResultPaths`).toHaveLength(requiredPaths.length);
    }
    for (const [status, policy] of Object.entries(statuses)) {
      if (status === 'planned') {
        expect(policy.forbiddenResultPaths, 'planned forbiddenResultPaths').toContain('/result/reproducibility');
        expect(policy.allowedResultPaths, 'planned allowedResultPaths').not.toContain('/result/reproducibility');
      } else {
        expect(policy.allowedResultPaths, `${status} allowedResultPaths`).toContain('/result/reproducibility');
      }
    }
  });

  // SDLC-TEST-CASE: WI-0109-10000000_TC-SCHEMA-OMITS-REPRODUCIBILITY
  it('WI-0109-10000000_TC-SCHEMA-OMITS-REPRODUCIBILITY shows review-result examples without reproducibility and describes it as omitted by new results', async () => {
    const schema = await reviewSchema();
    const sites: Record<string, JsonObject[]> = {
      '/examples/*/result': (schema.examples as JsonObject[]).map((example) => example.result as JsonObject),
      '/properties/result/examples': schema.properties.result.examples as JsonObject[],
      '/$defs/ReviewResult/examples': schema.$defs.ReviewResult.examples as JsonObject[],
    };
    for (const [site, examples] of Object.entries(sites)) {
      expect(examples.length, `${site} has an example`).toBeGreaterThan(0);
      for (const [index, example] of examples.entries()) {
        expect(example, `${site}[${index}] is a review result`).toHaveProperty('executionReceipt');
        expect(Object.keys(example), `${site}[${index}]`).not.toContain('reproducibility');
      }
    }
    const descriptions = {
      '/$defs/ReviewResult/properties/reproducibility': schema.$defs.ReviewResult.properties.reproducibility.description as string,
      '/$defs/Reproducibility': schema.$defs.Reproducibility.description as string,
    };
    for (const [pointer, description] of Object.entries(descriptions)) {
      expect(description, `${pointer} says optional`).toMatch(/optional/iu);
      expect(description, `${pointer} says new results omit it`).toMatch(/omit/iu);
    }
  });
});

const RECEIPT_TIMESTAMPS = ['startedAt', 'finishedAt'] as const;
const RECEIPT_REQUIRED_FIELDS = ['executionId', 'status'] as const;
const REVIEW_SCHEMA_FILE = 'schemas/sdlc-task-review/v1/sdlc-task-review.schema.json';
/** The schema locations WI-0180 reviewed: the work-item schemas, the shared definitions, and every task schema but the CLI response sdlc-task-next. */
const RECORD_SCHEMA_LOCATIONS = ['schemas/work-item', 'schemas/work-item-request', 'schemas/work-item-requirements', 'schemas/work-item-assessment', 'schemas/common'];
/** The JSON Pointers of the five execution-receipt examples of the review schema. */
const RECEIPT_EXAMPLE_POINTERS = [
  '/examples/0/result/executionReceipt',
  '/properties/result/examples/0/executionReceipt',
  '/$defs/ReviewResult/properties/executionReceipt/examples/0',
  '/$defs/ReviewResult/examples/0/executionReceipt',
  '/$defs/ExecutionReceipt/examples/0',
] as const;

/** Every *.schema.json file below `directory`, as repository-relative paths. */
async function schemaFiles(directory: string): Promise<string[]> {
  const entries = await readdir(join(packageRoot, directory), { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.schema.json'))
    .map((entry) => relative(packageRoot, join(entry.parentPath, entry.name)).split(sep).join('/'))
    .sort();
}

/** The value at a JSON Pointer of `document` (numeric segments index arrays); undefined when absent. */
function pointerValue(document: unknown, pointer: string): unknown {
  let value: any = document;
  for (const segment of pointer.split('/').slice(1)) {
    if (value === null || typeof value !== 'object') return undefined;
    value = value[segment.replace(/~1/gu, '/').replace(/~0/gu, '~')];
  }
  return value;
}

/** Walk every value of `value`, recording timestamp keys and `required` arrays that list a timestamp, as JSON Pointers. */
function timestampSites(value: unknown, pointer: string, keys: string[], required: string[]): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => timestampSites(item, `${pointer}/${index}`, keys, required));
    return;
  }
  if (value === null || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    const childPointer = `${pointer}/${key.replace(/~/gu, '~0').replace(/\//gu, '~1')}`;
    if ((RECEIPT_TIMESTAMPS as readonly string[]).includes(key)) keys.push(childPointer);
    if (key === 'required' && Array.isArray(child) && child.some((entry) => (RECEIPT_TIMESTAMPS as readonly unknown[]).includes(entry))) required.push(childPointer);
    timestampSites(child, childPointer, keys, required);
  }
}

describe('task-review/v1 execution receipt timestamps (WI-0180)', { timeout: 120_000 }, () => {
  // SDLC-TEST-CASE: WI-0180-10000000_TC-RECEIPT-WITHOUT-TIMESTAMPS
  it('WI-0180-10000000_TC-RECEIPT-WITHOUT-TIMESTAMPS accepts a complete review result whose receipt has no startedAt or finishedAt', async () => {
    const root = await createReviewRepository();
    const result = await setReviewTask(root, 'complete', (value) => {
      for (const field of RECEIPT_TIMESTAMPS) delete value.executionReceipt[field];
    });
    expect(Object.keys(result.executionReceipt).sort()).toEqual([...RECEIPT_REQUIRED_FIELDS].sort());
    const report = await validate(root);
    expect(allFindings(report)).toEqual([]);
    expect(report.valid).toBe(true);
  });

  // SDLC-TEST-CASE: WI-0180-10000000_TC-TIMESTAMPED-RECEIPT-VALID
  it('WI-0180-10000000_TC-TIMESTAMPED-RECEIPT-VALID keeps a complete review result whose receipt carries startedAt and finishedAt valid', async () => {
    const root = await createReviewRepository();
    const envelope = await readReviewTask(root);
    expect(envelope.task.status).toBe('complete');
    // The fixture receipt has the form existing review records have: both timestamps are present.
    for (const field of RECEIPT_TIMESTAMPS) expect(Object.keys(envelope.task.result.executionReceipt), field).toContain(field);
    const report = await validate(root);
    expect(allFindings(report)).toEqual([]);
    expect(report.valid).toBe(true);
  });

  // SDLC-TEST-CASE: WI-0180-10000000_TC-RECEIPT-ID-STILL-REQUIRED
  it('WI-0180-10000000_TC-RECEIPT-ID-STILL-REQUIRED still rejects a complete review result whose receipt has no executionId', async () => {
    const root = await createReviewRepository();
    const result = await setReviewTask(root, 'complete', (value) => {
      delete value.executionReceipt.executionId;
      for (const field of RECEIPT_TIMESTAMPS) delete value.executionReceipt[field];
    });
    expect(Object.keys(result.executionReceipt)).toEqual(['status']);
    const report = await validate(root);
    const findings = allFindings(report);
    expect(report.valid).toBe(false);
    expect(findings.some((finding) => finding.includes('executionId')), findings.join(' | ')).toBe(true);
    // A failure finding embeds the schema compiler's warnings, which name the two retained `date-time` property
    // definitions on every failure; only those exact lines are excluded, so a timestamp reported as required, or
    // named anywhere else, still fails the case.
    const timestampLines = findings
      .flatMap((finding) => finding.split('\n'))
      .filter((line) => RECEIPT_TIMESTAMPS.some((field) => line.includes(field)))
      .filter((line) => !/^unknown format "date-time" ignored in schema at path "#\/properties\/(?:startedAt|finishedAt)"$/u.test(line));
    expect(timestampLines).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0180-10000000_TC-RECEIPT-SCHEMA
  it('WI-0180-10000000_TC-RECEIPT-SCHEMA requires only executionId and status in the receipt and describes the timestamps as omitted by new results', async () => {
    const receipt = (await reviewSchema()).$defs.ExecutionReceipt as JsonObject;
    expect(new Set(receipt.required)).toEqual(new Set(RECEIPT_REQUIRED_FIELDS));
    expect(receipt.required).toHaveLength(RECEIPT_REQUIRED_FIELDS.length);
    expect(receipt.additionalProperties).toBe(false);
    for (const field of RECEIPT_TIMESTAMPS) {
      const property = receipt.properties[field] as JsonObject | undefined;
      expect(property, `${field} is still defined`).toMatchObject({ type: 'string', format: 'date-time' });
      expect(property?.description, `${field} says optional`).toMatch(/optional/iu);
      expect(property?.description, `${field} says new results omit it`).toMatch(/omit/iu);
    }
  });

  // SDLC-TEST-CASE: WI-0180-10000000_TC-SCHEMAS-WITHOUT-TIMESTAMPS
  it('WI-0180-10000000_TC-SCHEMAS-WITHOUT-TIMESTAMPS finds startedAt and finishedAt in no work-item or task schema but as the retained receipt properties', async () => {
    const taskLocations = (await readdir(join(packageRoot, 'schemas'), { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && entry.name.startsWith('sdlc-task-') && entry.name !== 'sdlc-task-next')
      .map((entry) => `schemas/${entry.name}`);
    expect(taskLocations).toContain('schemas/sdlc-task-review');
    const keys: string[] = [];
    const required: string[] = [];
    for (const location of [...RECORD_SCHEMA_LOCATIONS, ...taskLocations]) {
      const files = await schemaFiles(location);
      expect(files.length, `${location} has a schema file`).toBeGreaterThan(0);
      for (const file of files) timestampSites(JSON.parse(await readFile(join(packageRoot, file), 'utf8')), file, keys, required);
    }
    expect(required).toEqual([]);
    expect(keys.sort()).toEqual([`${REVIEW_SCHEMA_FILE}/$defs/ExecutionReceipt/properties/finishedAt`, `${REVIEW_SCHEMA_FILE}/$defs/ExecutionReceipt/properties/startedAt`]);
    const schema = await reviewSchema();
    for (const pointer of RECEIPT_EXAMPLE_POINTERS) {
      const example = pointerValue(schema, pointer) as JsonObject | undefined;
      expect(example, `${pointer} exists`).toBeTypeOf('object');
      for (const field of RECEIPT_REQUIRED_FIELDS) expect(Object.keys(example ?? {}), `${pointer} keeps ${field}`).toContain(field);
    }
  });
});
