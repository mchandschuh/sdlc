import { access, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import YAML from 'yaml';

const TEST_CASE_REFERENCE = /#test-case\/([A-Za-z][A-Za-z0-9._:-]*)/gu;
const TEST_CASE_ID = /^(?:[A-Z]{1,10}-[0-9]+-[0-9]{8}_)?TC-[A-Z0-9]+(?:-[A-Z0-9]+)*$/u;

/**
 * Add a complete test-strategy task to a copied work-item fixture that defines every test
 * case the work item references. Historical work items predate test-strategy tasks, so
 * their `#test-case/<id>` references have no definition; fixtures that rely on such a work
 * item validating need the definitions supplied. Returns the defined test-case ids.
 */
export async function defineReferencedTestCases(repositoryRoot: string, workItemId: string, orderKey = '05000000'): Promise<readonly string[]> {
  const directory = join(repositoryRoot, '.docs', 'work-items', workItemId);
  const stepsDirectory = join(directory, 'steps');
  const workItem = JSON.parse(await readFile(join(directory, 'work-item.json'), 'utf8')) as { requirements?: { items?: Array<{ id?: string }> } };
  const sources = [JSON.stringify(workItem)];
  for (const name of (await readdir(stepsDirectory)).sort()) sources.push(await readFile(join(stepsDirectory, name), 'utf8'));
  const ids = [...new Set(sources.flatMap((source) => [...source.matchAll(TEST_CASE_REFERENCE)].map((match) => match[1]!)))].sort();
  const invalid = ids.filter((id) => !TEST_CASE_ID.test(id));
  if (ids.length === 0 || invalid.length > 0) {
    throw new Error(`Cannot define test cases for ${workItemId}: ${ids.length === 0 ? 'no test-case references' : `invalid ids ${invalid.join(', ')}`}.`);
  }
  const requirementId = workItem.requirements?.items?.[0]?.id;
  if (!requirementId) throw new Error(`Cannot define test cases for ${workItemId}: work item declares no requirement.`);

  const taskUid = `${workItemId}-${orderKey}`;
  const path = join(stepsDirectory, `${taskUid}-test-strategy.yaml`);
  const exists = await access(path).then(() => true, () => false);
  if (exists) throw new Error(`Test-strategy fixture already exists: ${path}`);

  const owned = (suffix: string): string => `${taskUid}_${suffix}`;
  const requirementRef = `${workItemId}#work-item.json#requirement/${requirementId}`;
  const envelope = {
    schema: 'https://schemas.handschuh.dev/sdlc/task-envelope/v1',
    workItemId,
    taskUid,
    orderKey,
    parentTaskUid: null,
    taskType: 'test-strategy',
    processingStatus: 'processing_completed',
    title: 'Fixture test strategy',
    objective: `Define the test cases referenced by the ${workItemId} fixture.`,
    references: { required: [], informational: [] },
    dependsOn: [],
    task: {
      status: 'complete',
      taskSchema: 'https://schemas.handschuh.dev/sdlc/task-test-strategy/v1',
      intentSchema: 'https://schemas.handschuh.dev/sdlc/task-test-strategy/v1#/properties/intent',
      resultSchema: 'https://schemas.handschuh.dev/sdlc/task-test-strategy/v1#/properties/result',
      intent: {
        summary: `Fixture definitions for the test cases referenced by ${workItemId}.`,
        inputs: [{ id: owned('INPUT-REQ-001'), kind: 'requirement', ref: requirementRef, purpose: 'Fixture source requirement.', required: true }],
        requirements: [{ id: 'REQ-001', kind: 'requirement', statement: 'Fixture requirement.', inputRefs: [owned('INPUT-REQ-001')], required: true }],
        invariants: [{ id: owned('INV-001'), statement: 'Fixture invariant.', inputRefs: [owned('INPUT-REQ-001')], required: true }],
        objectives: [{ id: owned('OBJ-001'), statement: 'Fixture objective.', inputRefs: [owned('INPUT-REQ-001')], requirementRefs: ['REQ-001'], invariantRefs: [owned('INV-001')] }],
        nonGoals: ['Fixture definitions do not describe real test coverage.'],
      },
      result: {
        status: 'defined',
        testCases: ids.map((id) => ({
          id,
          title: `Fixture definition for ${id}`,
          type: 'unit',
          requirementLevel: 'required',
          purpose: 'Give the fixture reference a definition.',
          procedure: { executionMode: 'executable', target: 'fixture', steps: ['Run the fixture.'] },
          expectedOutcome: 'The fixture passes.',
          passCriteria: 'The fixture passes.',
          evidenceTier: 'unit',
          fixtureRefs: ['FIX-FIXTURE'],
          limitations: ['Synthetic fixture definition.'],
        })),
        fixtures: [{ id: 'FIX-FIXTURE', name: 'fixture', purpose: 'Fixture.', setup: 'None.', teardown: 'None.', sourceRefs: [requirementRef] }],
        coverage: [{ id: 'COV-001', requirementRefs: ['REQ-001'], invariantRefs: [owned('INV-001')], objectiveRefs: [owned('OBJ-001')], testCaseRefs: ids, rationale: 'Fixture coverage.' }],
        minimumRequiredTestCaseRefs: ids,
        recommendedTestCaseRefs: [],
        evidenceLimitations: ['Synthetic fixture definitions only.'],
      },
    },
  };
  await writeFile(path, YAML.stringify(envelope));
  return ids;
}
