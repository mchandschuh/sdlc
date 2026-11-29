import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { validateAgainstSchema } from '../src/core/work-item-validation.js';

const execFileAsync = promisify(execFile);
const repositoryRoot = resolve(import.meta.dirname, '..');

/** The WI-0046 baseline commit; the schema bytes at this commit are the comparison point. */
const BASELINE = 'c121b8b40e7db33386a79ea02e791de6a3c82062';
const V1_SCHEMA_PATH = 'sdlc-task-test-strategy/v1/sdlc-task-test-strategy.schema.json';
const V1 = `schemas/${V1_SCHEMA_PATH}`;

/** Descriptions that must ask for positive and negative cases and name the kinds of negative case. */
const TEST_CASE_GUIDANCE_POINTERS = [
  '/description',
  '/properties/result/oneOf/1/properties/testCases/description',
  '/properties/result/oneOf/1/properties/testCases/items/description',
  '/$defs/TestCase/description',
];
const TEST_CASE_GUIDANCE_TOKENS = ['positive', 'negative', 'invalid input', 'missing target', 'error exit', 'no mutation', 'boundary'];
/** Descriptions that must require a negative case in the minimum set for every behavior that can fail. */
const MINIMUM_SET_GUIDANCE_POINTERS = [
  '/properties/result/oneOf/1/properties/coverage/description',
  '/properties/result/oneOf/1/properties/coverage/items/description',
  '/$defs/Coverage/description',
  '/properties/result/oneOf/1/properties/minimumRequiredTestCaseRefs/description',
];
const MINIMUM_SET_GUIDANCE_TOKENS = ['negative', 'can fail'];
const ALL_GUIDANCE_POINTERS = [...TEST_CASE_GUIDANCE_POINTERS, ...MINIMUM_SET_GUIDANCE_POINTERS];

/** WI-0071 fixed the three pre-existing findings, so the schema now has none. */
const BASELINE_LINT_FINDINGS: string[] = [];

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function temporaryDirectory(prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

function validatorExecutable(): string {
  if (process.env.SDLC_SCHEMA_VALIDATE) return process.env.SDLC_SCHEMA_VALIDATE;
  const local = '/home/michael/.cline/skills/sdlc/node_modules/.bin/schema-validate';
  return existsSync(local) ? local : 'schema-validate';
}

/** A validator environment without the user's schema registry or sdlc configuration. */
function isolatedEnvironment(home: string): NodeJS.ProcessEnv {
  const environment = { ...process.env, HOME: home };
  delete environment.SDLC_CONFIG;
  return environment;
}

async function changedSchemaText(): Promise<string> {
  return readFile(join(repositoryRoot, V1), 'utf8');
}

async function baselineBlob(path: string): Promise<Buffer> {
  const { stdout } = await execFileAsync('git', ['-C', repositoryRoot, 'show', `${BASELINE}:${path}`], { encoding: 'buffer', maxBuffer: 16 * 1024 * 1024 });
  return stdout;
}

async function changedSchema(): Promise<JsonObject> {
  return JSON.parse(await changedSchemaText()) as JsonObject;
}

async function baselineSchema(): Promise<JsonObject> {
  return JSON.parse((await baselineBlob(V1)).toString('utf8')) as JsonObject;
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function pointerSegments(pointer: string): string[] {
  return pointer === '' ? [] : pointer.slice(1).split('/').map((segment) => segment.replace(/~1/gu, '/').replace(/~0/gu, '~'));
}

function pointerGet(document: Json, pointer: string): Json | undefined {
  let current: Json | undefined = document;
  for (const segment of pointerSegments(pointer)) {
    if (Array.isArray(current)) current = current[Number(segment)];
    else if (isObject(current)) current = current[segment];
    else return undefined;
  }
  return current;
}

function pointerSet(document: Json, pointer: string, value: Json): void {
  const segments = pointerSegments(pointer);
  const parent = pointerGet(document, segments.slice(0, -1).map((segment) => `/${segment}`).join(''));
  const last = segments.at(-1)!;
  if (Array.isArray(parent)) parent[Number(last)] = value;
  else if (isObject(parent)) parent[last] = value;
  else throw new Error(`No parent for ${pointer}`);
}

function arrayAt(document: Json, pointer: string): Json[] {
  const value = pointerGet(document, pointer);
  if (!Array.isArray(value)) throw new Error(`Expected an array at ${pointer}`);
  return value;
}

// ---------------------------------------------------------------------------
// Guidance token check (REQ_001)

interface MissingToken {
  readonly pointer: string;
  readonly token: string;
}

function missingGuidanceTokens(schema: JsonObject): MissingToken[] {
  const missing: MissingToken[] = [];
  const check = (pointers: readonly string[], tokens: readonly string[]): void => {
    for (const pointer of pointers) {
      const description = pointerGet(schema, pointer);
      const text = typeof description === 'string' ? description.toLowerCase() : '';
      for (const token of tokens) if (!text.includes(token)) missing.push({ pointer, token });
    }
  };
  check(TEST_CASE_GUIDANCE_POINTERS, TEST_CASE_GUIDANCE_TOKENS);
  check(MINIMUM_SET_GUIDANCE_POINTERS, MINIMUM_SET_GUIDANCE_TOKENS);
  return missing;
}

function reportedPointers(missing: readonly MissingToken[]): string[] {
  return [...new Set(missing.map((entry) => entry.pointer))].sort();
}

// ---------------------------------------------------------------------------
// Example polarity check (REQ_002_AC_001, REQ_002_AC_002)

/** Each site is an array of test-case examples, addressed by its JSON pointer. */
function testCaseExampleSites(schema: JsonObject): string[] {
  const sites = ['/properties/result/oneOf/1/properties/testCases/items/examples', '/$defs/TestCase/examples'];
  arrayAt(schema, '/properties/result/oneOf/1/properties/testCases/examples').forEach((_, index) => sites.push(`/properties/result/oneOf/1/properties/testCases/examples/${index}`));
  arrayAt(schema, '/properties/result/oneOf/1/examples').forEach((_, index) => sites.push(`/properties/result/oneOf/1/examples/${index}/testCases`));
  arrayAt(schema, '/examples').forEach((_, index) => sites.push(`/examples/${index}/result/testCases`));
  return sites;
}

type Polarity = 'positive' | 'negative';

function classify(testCase: Json): Polarity | null {
  const purpose = isObject(testCase) && typeof testCase.purpose === 'string' ? testCase.purpose : '';
  const words = new Set([...purpose.matchAll(/\b(positive|negative)\b/giu)].map((match) => match[1]!.toLowerCase() as Polarity));
  return words.size === 1 ? [...words][0]! : null;
}

interface PolarityFinding {
  readonly pointer: string;
  readonly problem: 'unclassified' | 'missing-positive' | 'missing-negative';
}

function polarityFindings(schema: JsonObject): PolarityFinding[] {
  const findings: PolarityFinding[] = [];
  for (const site of testCaseExampleSites(schema)) {
    const seen = new Set<Polarity>();
    arrayAt(schema, site).forEach((testCase, index) => {
      const polarity = classify(testCase);
      if (polarity === null) findings.push({ pointer: `${site}/${index}`, problem: 'unclassified' });
      else seen.add(polarity);
    });
    if (!seen.has('positive')) findings.push({ pointer: site, problem: 'missing-positive' });
    if (!seen.has('negative')) findings.push({ pointer: site, problem: 'missing-negative' });
  }
  return findings;
}

/** Consistency of a full strategy result example: both polarities referenced, no dangling id. */
function strategyExampleFindings(result: Json, label: string): string[] {
  if (!isObject(result)) return [`${label}: not an object`];
  const findings: string[] = [];
  const testCases = Array.isArray(result.testCases) ? result.testCases.filter(isObject) : [];
  const polarityById = new Map(testCases.map((testCase) => [testCase.id as string, classify(testCase)]));
  const fixtureIds = new Set((Array.isArray(result.fixtures) ? result.fixtures.filter(isObject) : []).map((fixture) => fixture.id as string));
  const strings = (value: Json | undefined): string[] => (Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : []);
  const checkRefs = (name: string, refs: string[]): void => {
    for (const ref of refs) if (!polarityById.has(ref)) findings.push(`${label}: ${name} names unknown test case ${ref}`);
    for (const polarity of ['positive', 'negative'] as const) {
      if (!refs.some((ref) => polarityById.get(ref) === polarity)) findings.push(`${label}: ${name} has no ${polarity} test case`);
    }
  };
  checkRefs('minimumRequiredTestCaseRefs', strings(result.minimumRequiredTestCaseRefs));
  checkRefs('coverage testCaseRefs', (Array.isArray(result.coverage) ? result.coverage.filter(isObject) : []).flatMap((entry) => strings(entry.testCaseRefs)));
  for (const testCase of testCases) {
    for (const fixtureRef of strings(testCase.fixtureRefs)) {
      if (!fixtureIds.has(fixtureRef)) findings.push(`${label}: ${String(testCase.id)} names unknown fixture ${fixtureRef}`);
    }
  }
  return findings;
}

// ---------------------------------------------------------------------------
// Example validity check (REQ_002_AC_003, REQ_002_AC_004)

const SCHEMA_MAP_KEYWORDS = new Set(['properties', '$defs', 'definitions', 'patternProperties', 'dependentSchemas']);
const SCHEMA_ARRAY_KEYWORDS = new Set(['oneOf', 'anyOf', 'allOf', 'prefixItems']);
const SCHEMA_VALUE_KEYWORDS = new Set(['items', 'additionalProperties', 'not', 'if', 'then', 'else', 'contains', 'propertyNames', 'unevaluatedItems', 'unevaluatedProperties', 'additionalItems']);

function escapePointerSegment(segment: string): string {
  return segment.replace(/~/gu, '~0').replace(/\//gu, '~1');
}

/** Visit every subschema reachable through the schema keywords, never through annotation or value keywords. */
function visitSubschemas(schema: Json, pointer: string, visit: (subschema: JsonObject, pointer: string) => void): void {
  if (!isObject(schema)) return;
  visit(schema, pointer);
  for (const [keyword, value] of Object.entries(schema)) {
    const base = `${pointer}/${escapePointerSegment(keyword)}`;
    if (SCHEMA_MAP_KEYWORDS.has(keyword) && isObject(value)) {
      for (const [name, child] of Object.entries(value)) visitSubschemas(child, `${base}/${escapePointerSegment(name)}`, visit);
    } else if (SCHEMA_ARRAY_KEYWORDS.has(keyword) && Array.isArray(value)) {
      value.forEach((child, index) => visitSubschemas(child, `${base}/${index}`, visit));
    } else if (SCHEMA_VALUE_KEYWORDS.has(keyword)) {
      visitSubschemas(value, base, visit);
    }
  }
}

interface ExampleSite {
  readonly key: string;
  readonly pointer: string;
  readonly subschema: JsonObject;
  readonly examples: Json[];
}

function exampleSites(schema: JsonObject): ExampleSite[] {
  const sites: ExampleSite[] = [];
  visitSubschemas(schema, '', (subschema, pointer) => {
    if (!Array.isArray(subschema.examples)) return;
    const standalone = clone(subschema);
    delete standalone.$id;
    delete standalone.$schema;
    sites.push({ key: `site_${sites.length}`, pointer: `${pointer}/examples`, subschema: standalone, examples: subschema.examples });
  });
  return sites;
}

interface ExampleValidation {
  readonly exitCode: number;
  readonly sites: ExampleSite[];
  /** Pointers of the example sites that have at least one validator error. */
  readonly failingPointers: string[];
  readonly errors: unknown[];
}

/** Validate every example against its declaring subschema with a single validator process. */
async function validateExamples(schema: JsonObject): Promise<ExampleValidation> {
  const root = await temporaryDirectory('sdlc-wi-0046-examples-');
  const sites = exampleSites(schema);
  const wrapper = {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: 'https://schemas.example.invalid/wi-0046/example-sites',
    type: 'object',
    additionalProperties: false,
    required: sites.map((site) => site.key),
    properties: Object.fromEntries(sites.map((site) => [site.key, { type: 'array', items: site.subschema }])),
  };
  const document = Object.fromEntries(sites.map((site) => [site.key, site.examples]));
  await mkdir(join(root, 'schemas'));
  await mkdir(join(root, 'home'));
  await writeFile(join(root, 'schemas', 'example-sites.schema.json'), JSON.stringify(wrapper, null, 2));
  await writeFile(join(root, 'document.json'), JSON.stringify(document, null, 2));
  let exitCode = 0;
  let stdout = '';
  try {
    stdout = (await execFileAsync(validatorExecutable(), ['--json', '--root', join(root, 'schemas'), '--schema', join(root, 'schemas', 'example-sites.schema.json'), '--document', join(root, 'document.json')], {
      cwd: root,
      env: isolatedEnvironment(join(root, 'home')),
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    })).stdout;
  } catch (error) {
    const failure = error as { code?: number; stdout?: string };
    exitCode = typeof failure.code === 'number' ? failure.code : 1;
    stdout = failure.stdout ?? '';
  }
  const report = JSON.parse(stdout) as { errors?: Array<{ instancePath?: string }> };
  const errors = report.errors ?? [];
  const pointerByKey = new Map(sites.map((site) => [site.key, site.pointer]));
  const failingPointers = [...new Set(errors.map((error) => pointerByKey.get((error.instancePath ?? '').split('/')[1] ?? '') ?? `unmapped:${error.instancePath ?? ''}`))].sort();
  return { exitCode, sites, failingPointers, errors };
}

// ---------------------------------------------------------------------------
// Constraint projection (REQ_003_AC_001)

/** Remove every `description` and `examples` schema keyword, keeping properties or definitions with those names. */
function projectConstraints(schema: Json): Json {
  if (!isObject(schema)) return schema;
  const projected: JsonObject = {};
  for (const [keyword, value] of Object.entries(schema)) {
    if (keyword === 'description' || keyword === 'examples') continue;
    if (SCHEMA_MAP_KEYWORDS.has(keyword) && isObject(value)) {
      projected[keyword] = Object.fromEntries(Object.entries(value).map(([name, child]) => [name, projectConstraints(child)]));
    } else if (SCHEMA_ARRAY_KEYWORDS.has(keyword) && Array.isArray(value)) {
      projected[keyword] = value.map(projectConstraints);
    } else if (SCHEMA_VALUE_KEYWORDS.has(keyword)) {
      projected[keyword] = projectConstraints(value);
    } else {
      projected[keyword] = value;
    }
  }
  return projected;
}

// ---------------------------------------------------------------------------
// Fixture strategy documents (REQ_003_AC_002)

const POSITIVE_CASE: JsonObject = {
  id: 'TC-002',
  title: 'Persist a valid event once',
  type: 'unit',
  requirementLevel: 'required',
  purpose: 'Positive case: prove a well-formed event is accepted and persisted exactly once.',
  procedure: {
    executionMode: 'executable',
    target: 'Validation service unit test: persistsValidEventOnce',
    steps: ['Arrange a valid event fixture and a persistence spy.', 'Act by invoking the validation service.', 'Assert acceptance and one persistence call.'],
    command: 'npm test -- test/validation/service.test.ts',
  },
  expectedOutcome: 'The service accepts the event and persistence receives one call.',
  passCriteria: 'The test process exits zero and all assertions pass.',
  evidenceTier: 'unit',
  fixtureRefs: [],
  limitations: ['This check does not prove behavior against a real persistence provider.'],
};

function strategyFixtures(baselineRootExample: JsonObject): Array<[string, JsonObject]> {
  const positiveOnly = clone(baselineRootExample);
  const positiveResult = positiveOnly.result as JsonObject;
  positiveResult.testCases = [clone(POSITIVE_CASE)];
  positiveResult.coverage = [{ ...(clone((positiveResult.coverage as Json[])[0]) as JsonObject), testCaseRefs: ['TC-002'] }];
  positiveResult.minimumRequiredTestCaseRefs = ['TC-002'];

  const mixed = clone(baselineRootExample);
  const mixedResult = mixed.result as JsonObject;
  const negative = clone((mixedResult.testCases as Json[])[0]) as JsonObject;
  negative.purpose = 'Negative case: prove malformed input is rejected before persistence.';
  mixedResult.testCases = [negative, clone(POSITIVE_CASE)];
  mixedResult.coverage = [{ ...(clone((mixedResult.coverage as Json[])[0]) as JsonObject), testCaseRefs: ['TC-001', 'TC-002'] }];
  mixedResult.minimumRequiredTestCaseRefs = ['TC-001', 'TC-002'];

  const malformed = (mutate: (testCase: JsonObject) => void): JsonObject => {
    const document = clone(mixed);
    mutate(((document.result as JsonObject).testCases as JsonObject[])[1]!);
    return document;
  };
  return [
    ['positive-only', positiveOnly],
    ['mixed', mixed],
    ['baseline-root-example', clone(baselineRootExample)],
    ['missing-pass-criteria', malformed((testCase) => { delete testCase.passCriteria; })],
    ['invalid-evidence-tier', malformed((testCase) => { testCase.evidenceTier = 'production'; })],
    ['invalid-test-case-id', malformed((testCase) => { testCase.id = 'bad id'; })],
  ];
}

async function schemaRoot(schemaText: string): Promise<string> {
  const root = await temporaryDirectory('sdlc-wi-0046-schema-root-');
  await mkdir(dirname(join(root, 'schemas', V1_SCHEMA_PATH)), { recursive: true });
  await writeFile(join(root, 'schemas', V1_SCHEMA_PATH), schemaText);
  return root;
}

function normalizeFindings(findings: readonly string[], root: string): string[] {
  // validateAgainstSchema writes each document to a fresh sdlc-schema-document-* directory under the OS temporary directory.
  return findings.map((finding) => finding.split(root).join('<schema-root>').replace(/[^\s'"]*sdlc-schema-document-[^/\s]+/gu, '<document-root>'));
}

// ---------------------------------------------------------------------------

describe('WI-0046 test-strategy v1 positive and negative guidance', { timeout: 120_000 }, () => {
  // SDLC-TEST-CASE: WI-0046-10000000_TC-GUIDANCE-TOKENS
  it('WI-0046-10000000_TC-GUIDANCE-TOKENS finds the positive and negative guidance in every named description', async () => {
    expect(missingGuidanceTokens(await changedSchema())).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0046-10000000_TC-GUIDANCE-TOKENS-ABSENT
  it('WI-0046-10000000_TC-GUIDANCE-TOKENS-ABSENT reports every named pointer when the guidance is missing', async () => {
    const baseline = await baselineSchema();
    expect(reportedPointers(missingGuidanceTokens(baseline))).toEqual([...ALL_GUIDANCE_POINTERS].sort());

    const edited = await changedSchema();
    const replaced = '/properties/result/oneOf/1/properties/testCases/items/description';
    pointerSet(edited, replaced, pointerGet(baseline, replaced)!);
    expect(reportedPointers(missingGuidanceTokens(edited))).toEqual([replaced]);
  });

  // SDLC-TEST-CASE: WI-0046-10000000_TC-EXAMPLE-POLARITY
  it('WI-0046-10000000_TC-EXAMPLE-POLARITY shows a positive and a negative case at every test-case example site', async () => {
    const schema = await changedSchema();
    const sites = testCaseExampleSites(schema);
    expect(sites).toEqual(expect.arrayContaining([
      '/properties/result/oneOf/1/properties/testCases/items/examples',
      '/$defs/TestCase/examples',
      '/properties/result/oneOf/1/properties/testCases/examples/0',
      '/properties/result/oneOf/1/examples/0/testCases',
      '/examples/0/result/testCases',
    ]));
    expect(polarityFindings(schema)).toEqual([]);
    expect([
      ...strategyExampleFindings(pointerGet(schema, '/examples/0/result')!, '/examples/0/result'),
      ...strategyExampleFindings(pointerGet(schema, '/properties/result/oneOf/1/examples/0')!, '/properties/result/oneOf/1/examples/0'),
    ]).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0046-10000000_TC-POLARITY-MISSING-DETECTED
  it('WI-0046-10000000_TC-POLARITY-MISSING-DETECTED reports a site that shows only one polarity or an unlabeled example', async () => {
    const itemsSite = '/properties/result/oneOf/1/properties/testCases/items/examples';
    const withoutPositive = await changedSchema();
    pointerSet(withoutPositive, itemsSite, arrayAt(withoutPositive, itemsSite).filter((testCase) => classify(testCase) !== 'positive'));
    expect(polarityFindings(withoutPositive)).toEqual([{ pointer: itemsSite, problem: 'missing-positive' }]);

    const defsSite = '/$defs/TestCase/examples';
    const unlabeled = await changedSchema();
    const defsExamples = arrayAt(unlabeled, defsSite);
    const labeledIndex = defsExamples.findIndex((testCase) => classify(testCase) === 'negative');
    expect(labeledIndex).toBeGreaterThanOrEqual(0);
    const target = defsExamples[labeledIndex] as JsonObject;
    target.purpose = (target.purpose as string).replace(/\b(positive|negative)\b\s*/giu, '');
    expect(classify(target)).toBeNull();
    expect(polarityFindings(unlabeled)).toEqual([
      { pointer: `${defsSite}/${labeledIndex}`, problem: 'unclassified' },
      { pointer: defsSite, problem: 'missing-negative' },
    ]);

    const baseline = await baselineSchema();
    const baselineSites = testCaseExampleSites(baseline);
    const baselineFindings = polarityFindings(baseline);
    for (const site of baselineSites) {
      expect(baselineFindings, site).toEqual(expect.arrayContaining([
        { pointer: site, problem: 'missing-positive' },
        { pointer: site, problem: 'missing-negative' },
      ]));
    }
    const expectedBaseline = baselineSites.flatMap((site) => [
      ...arrayAt(baseline, site).map((_, index) => ({ pointer: `${site}/${index}`, problem: 'unclassified' })),
      { pointer: site, problem: 'missing-positive' },
      { pointer: site, problem: 'missing-negative' },
    ]);
    expect(baselineFindings).toEqual(expectedBaseline);
  });

  // SDLC-TEST-CASE: WI-0046-10000000_TC-EXAMPLES-VALIDATE
  it('WI-0046-10000000_TC-EXAMPLES-VALIDATE validates every example against the subschema that declares it', async () => {
    const result = await validateExamples(await changedSchema());
    const pointers = result.sites.map((site) => site.pointer);
    expect(pointers).toEqual(expect.arrayContaining([
      '/examples',
      '/properties/result/oneOf/1/examples',
      '/properties/result/oneOf/1/properties/testCases/examples',
      '/properties/result/oneOf/1/properties/testCases/items/examples',
      '/$defs/TestCase/examples',
    ]));
    expect(result.sites.length).toBeGreaterThan(100);
    expect(result.errors).toEqual([]);
    expect(result.exitCode).toBe(0);
  });

  // SDLC-TEST-CASE: WI-0046-10000000_TC-MALFORMED-EXAMPLE-DETECTED
  it('WI-0046-10000000_TC-MALFORMED-EXAMPLE-DETECTED detects malformed examples at the inline and $defs test-case sites', async () => {
    const schema = await changedSchema();
    const itemsSite = '/properties/result/oneOf/1/properties/testCases/items/examples';
    const defsSite = '/$defs/TestCase/examples';
    const badId = clone(arrayAt(schema, itemsSite)[0]) as JsonObject;
    badId.id = 'bad id';
    delete badId.passCriteria;
    arrayAt(schema, itemsSite).push(badId);
    const badTier = clone(arrayAt(schema, defsSite)[0]) as JsonObject;
    badTier.evidenceTier = 'production';
    arrayAt(schema, defsSite).push(badTier);

    const result = await validateExamples(schema);
    expect(result.exitCode).not.toBe(0);
    expect(result.failingPointers).toEqual([defsSite, itemsSite].sort());
  });

  // SDLC-TEST-CASE: WI-0046-10000000_TC-CONSTRAINTS-UNCHANGED
  it('WI-0046-10000000_TC-CONSTRAINTS-UNCHANGED keeps every non-annotation keyword identical to the baseline', async () => {
    const baselineProjection = projectConstraints(await baselineSchema());
    expect(projectConstraints(await changedSchema())).toEqual(baselineProjection);

    // The projection keeps properties named description or examples, so it is not blind to them.
    expect(pointerGet(baselineProjection, '/properties/result/oneOf/1/properties/testCases/items/properties/purpose')).toBeDefined();

    const addedRequired = await changedSchema();
    arrayAt(addedRequired, '/properties/result/oneOf/1/properties/testCases/items/required').push('notes');
    expect(projectConstraints(addedRequired)).not.toEqual(baselineProjection);

    const changedEnum = await changedSchema();
    const tiers = arrayAt(changedEnum, '/properties/result/oneOf/1/properties/testCases/items/properties/evidenceTier/enum');
    tiers[tiers.indexOf('unit')] = 'unit-test';
    expect(projectConstraints(changedEnum)).not.toEqual(baselineProjection);
  });

  // SDLC-TEST-CASE: WI-0046-10000000_TC-FIXTURE-STRATEGIES-IDENTICAL
  it('WI-0046-10000000_TC-FIXTURE-STRATEGIES-IDENTICAL validates fixture strategies identically against the baseline and changed schema', async () => {
    const baselineText = (await baselineBlob(V1)).toString('utf8');
    const baselineRoot = await schemaRoot(baselineText);
    const changedRoot = await schemaRoot(await changedSchemaText());
    const rootExample = arrayAt(JSON.parse(baselineText) as JsonObject, '/examples')[0] as JsonObject;

    for (const [name, document] of strategyFixtures(rootExample)) {
      const before = normalizeFindings(await validateAgainstSchema(V1_SCHEMA_PATH, document, baselineRoot), baselineRoot);
      const after = normalizeFindings(await validateAgainstSchema(V1_SCHEMA_PATH, document, changedRoot), changedRoot);
      expect(after, name).toEqual(before);
      if (name.startsWith('missing-') || name.startsWith('invalid-')) expect(before.length, name).toBeGreaterThan(0);
      else expect(before, name).toEqual([]);
    }
  });

  // SDLC-TEST-CASE: WI-0046-10000000_TC-SCHEMA-LINT-BASELINE
  it('WI-0046-10000000_TC-SCHEMA-LINT-BASELINE keeps the schema-validate findings equal to the baseline set', async () => {
    const root = await temporaryDirectory('sdlc-wi-0046-lint-');
    await mkdir(join(root, 'home'));
    const copy = join(root, 'sdlc-task-test-strategy.schema.json');
    await writeFile(copy, await changedSchemaText());
    let stdout = '';
    try {
      stdout = (await execFileAsync(validatorExecutable(), ['--json', copy], { cwd: root, env: isolatedEnvironment(join(root, 'home')), encoding: 'utf8' })).stdout;
    } catch (error) {
      stdout = (error as { stdout?: string }).stdout ?? '';
    }
    const report = JSON.parse(stdout) as { reports: Array<{ findings: Array<{ code: string; path: string }> }> };
    const findings = report.reports.flatMap((entry) => entry.findings.map((finding) => `${finding.code} ${finding.path}`)).sort();
    expect(findings).toEqual(BASELINE_LINT_FINDINGS);
  });
});

// ---------------------------------------------------------------------------
// WI-0082: polarity at the remaining example sites (REQ_001_AC_001, REQ_002_AC_001)

/** The test-case examples whose purpose labels give each referenced id its polarity. */
const TEST_CASE_ITEMS_EXAMPLES = '/properties/result/oneOf/1/properties/testCases/items/examples';
/** Sites holding an array of `purpose` strings. */
const PURPOSE_EXAMPLE_SITES = [
  '/properties/result/oneOf/1/properties/testCases/items/properties/purpose/examples',
  '/$defs/TestCase/properties/purpose/examples',
];
/** Sites holding an array of test-case id lists (minimumRequiredTestCaseRefs examples). */
const REF_LIST_EXAMPLE_SITES = ['/properties/result/oneOf/1/properties/minimumRequiredTestCaseRefs/examples'];
/** Sites holding an array of coverage arrays (each example is a whole coverage list). */
const COVERAGE_LIST_EXAMPLE_SITES = ['/properties/result/oneOf/1/properties/coverage/examples'];
/** Sites holding an array of single coverage entries. */
const COVERAGE_ENTRY_EXAMPLE_SITES = ['/properties/result/oneOf/1/properties/coverage/items/examples', '/$defs/Coverage/examples'];
const REMAINING_EXAMPLE_SITES = [...PURPOSE_EXAMPLE_SITES, ...REF_LIST_EXAMPLE_SITES, ...COVERAGE_LIST_EXAMPLE_SITES, ...COVERAGE_ENTRY_EXAMPLE_SITES];

interface SiteFinding {
  /** The examples pointer of the site that holds the problem. */
  readonly site: string;
  readonly problem: 'unlabeled-purpose' | 'missing-positive' | 'missing-negative' | 'unknown-test-case';
  readonly detail: string;
}

interface RemainingSitesCheck {
  readonly checkedSites: string[];
  readonly findings: SiteFinding[];
}

/** A purpose is labeled when it starts with exactly one polarity label and names no other polarity word. */
function purposeLabel(purpose: string): Polarity | null {
  const label = /^(Negative|Positive) case: /u.exec(purpose);
  const words = [...purpose.matchAll(/\b(positive|negative)\b/giu)];
  return label !== null && words.length === 1 ? (label[1]!.toLowerCase() as Polarity) : null;
}

function remainingExampleSitesCheck(schema: JsonObject): RemainingSitesCheck {
  const checkedSites: string[] = [];
  const findings: SiteFinding[] = [];
  const polarityById = new Map(arrayAt(schema, TEST_CASE_ITEMS_EXAMPLES).filter(isObject).map((testCase) => [String(testCase.id), classify(testCase)]));
  const checkRefs = (site: string, label: string, refs: Json | undefined): void => {
    const ids = Array.isArray(refs) ? refs.filter((ref): ref is string => typeof ref === 'string') : [];
    for (const id of ids) if (!polarityById.has(id)) findings.push({ site, problem: 'unknown-test-case', detail: `${label} names ${id}` });
    for (const polarity of ['negative', 'positive'] as const) {
      if (!ids.some((id) => polarityById.get(id) === polarity)) findings.push({ site, problem: `missing-${polarity}`, detail: `${label} lists ${JSON.stringify(ids)}` });
    }
  };
  const coverageEntries = (site: string, label: string, entries: Json): void => {
    (Array.isArray(entries) ? entries : [entries]).forEach((entry, index) => {
      checkRefs(site, Array.isArray(entries) ? `${label}/${index}` : label, isObject(entry) ? entry.testCaseRefs : undefined);
    });
  };
  for (const site of PURPOSE_EXAMPLE_SITES) {
    checkedSites.push(site);
    arrayAt(schema, site).forEach((purpose, index) => {
      if (typeof purpose !== 'string' || purposeLabel(purpose) === null) findings.push({ site, problem: 'unlabeled-purpose', detail: `${site}/${index}: ${JSON.stringify(purpose)}` });
    });
  }
  for (const site of REF_LIST_EXAMPLE_SITES) {
    checkedSites.push(site);
    arrayAt(schema, site).forEach((refs, index) => checkRefs(site, `${site}/${index}`, refs));
  }
  for (const site of COVERAGE_LIST_EXAMPLE_SITES) {
    checkedSites.push(site);
    arrayAt(schema, site).forEach((coverage, index) => coverageEntries(site, `${site}/${index}`, Array.isArray(coverage) ? coverage : []));
  }
  for (const site of COVERAGE_ENTRY_EXAMPLE_SITES) {
    checkedSites.push(site);
    arrayAt(schema, site).forEach((entry, index) => coverageEntries(site, `${site}/${index}`, entry));
  }
  return { checkedSites, findings };
}

/** The single-case form each site held before WI-0082, as stated in its request. */
function singleCaseForm(schema: JsonObject, site: string): Json {
  if (PURPOSE_EXAMPLE_SITES.includes(site)) return ['Prove the validation boundary for malformed input.'];
  if (REF_LIST_EXAMPLE_SITES.includes(site)) return [['TC-001']];
  const singleEntry = (entry: Json): Json => ({ ...(clone(entry) as JsonObject), testCaseRefs: ['TC-001'] });
  if (COVERAGE_LIST_EXAMPLE_SITES.includes(site)) return arrayAt(schema, site).map((coverage) => (Array.isArray(coverage) ? coverage.map(singleEntry) : coverage));
  return arrayAt(schema, site).map(singleEntry);
}

describe('WI-0082 test-strategy v1 polarity at the remaining example sites', () => {
  // SDLC-TEST-CASE: WI-0082-10000000_TC-EXAMPLE-SITES-POLARITY
  it('WI-0082-10000000_TC-EXAMPLE-SITES-POLARITY shows labeled purposes and negative and positive refs at the six remaining example sites', async () => {
    const schema = await changedSchema();
    const polarityById = Object.fromEntries(arrayAt(schema, TEST_CASE_ITEMS_EXAMPLES).filter(isObject).map((testCase) => [String(testCase.id), classify(testCase)]));
    expect(polarityById).toEqual({ 'TC-001': 'negative', 'TC-002': 'positive' });

    const result = remainingExampleSitesCheck(schema);
    expect(result.checkedSites).toEqual([
      '/properties/result/oneOf/1/properties/testCases/items/properties/purpose/examples',
      '/$defs/TestCase/properties/purpose/examples',
      '/properties/result/oneOf/1/properties/minimumRequiredTestCaseRefs/examples',
      '/properties/result/oneOf/1/properties/coverage/examples',
      '/properties/result/oneOf/1/properties/coverage/items/examples',
      '/$defs/Coverage/examples',
    ]);
    expect(result.findings).toEqual([]);
    for (const site of PURPOSE_EXAMPLE_SITES) expect(arrayAt(schema, site).length, site).toBeGreaterThan(0);
  });

  // SDLC-TEST-CASE: WI-0082-10000000_TC-SINGLE-CASE-FORM-DETECTED
  it('WI-0082-10000000_TC-SINGLE-CASE-FORM-DETECTED reports a site that still holds its single-case form or names an unknown test case', async () => {
    const onDisk = await changedSchemaText();
    for (const site of REMAINING_EXAMPLE_SITES) {
      const copy = await changedSchema();
      pointerSet(copy, site, singleCaseForm(copy, site));
      const { findings } = remainingExampleSitesCheck(copy);
      expect(findings.length, site).toBeGreaterThan(0);
      expect(findings.filter((finding) => finding.site !== site), site).toEqual([]);
    }

    const unknownSite = '/properties/result/oneOf/1/properties/minimumRequiredTestCaseRefs/examples';
    const withUnknown = await changedSchema();
    (arrayAt(withUnknown, unknownSite)[0] as Json[]).push('TC-999');
    expect(remainingExampleSitesCheck(withUnknown).findings).toEqual([
      { site: unknownSite, problem: 'unknown-test-case', detail: `${unknownSite}/0 names TC-999` },
    ]);

    expect(await changedSchemaText()).toBe(onDisk);
  });
});
