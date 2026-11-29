/**
 * WI-0109: the task-review/v1 review result no longer requires `reproducibility`, whose four digests no sdlc
 * command computes. These tests validate review results in a temporary repository holding the stored
 * WI-0082 fixture (a completed work item whose review record carries the four all-zero digests that existing
 * records hold), and read the review schema's required lists, examples and descriptions.
 */
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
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
