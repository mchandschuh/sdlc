import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { validateAgainstSchema } from '../../src/core/work-item-validation.js';

// WI-0373: the schema sdlc-run-record/v1, the contract between the run journal, the reports and any export of the agent
// metrics design. The tests validate the schema's examples, the synthetic records of tests/fixtures/sdlc-run-record/
// and values built from them against the schema file of the checkout, and read nothing else of the repository.

const SCHEMA_PATH = 'sdlc-run-record/v1/sdlc-run-record.schema.json';
const SCHEMA_ID = 'https://schemas.handschuh.dev/sdlc/run-record/v1';
const FIXTURES = join(process.cwd(), 'tests', 'fixtures', 'sdlc-run-record');
const OUTCOMES = ['accepted', 'revise', 'advanced', 'flagged', 'blocked', 'cancelled', 'crashed', 'abandoned'];
const TOKEN_KINDS = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'];
const LEVELS = ['routine', 'moderate', 'high'];
const SCORES = ['complexity', 'risk', 'levelOfEffort'];
// Every test validates many records one after the other.
const TIMEOUT = 120_000;

type Json = Record<string, any>;

async function schema(): Promise<Json> {
  return JSON.parse(await readFile(join(process.cwd(), 'schemas', SCHEMA_PATH), 'utf8')) as Json;
}

/** FIX-RECORDS: every fixture record, by its file name without `.json`. */
async function fixtures(): Promise<Map<string, Json>> {
  const names = (await readdir(FIXTURES)).filter((name) => name.endsWith('.json')).sort();
  const records = new Map<string, Json>();
  for (const name of names) records.set(name.slice(0, -'.json'.length), JSON.parse(await readFile(join(FIXTURES, name), 'utf8')) as Json);
  return records;
}

async function fixture(name: string): Promise<Json> {
  return JSON.parse(await readFile(join(FIXTURES, `${name}.json`), 'utf8')) as Json;
}

/** A copy of `record` with one change. */
function changed(record: Json, change: (copy: Json) => void): Json {
  const copy = structuredClone(record);
  change(copy);
  return copy;
}

function without(record: Json, member: string): Json {
  return changed(record, (copy) => { delete copy[member]; });
}

async function accepted(value: unknown, label: string): Promise<void> {
  expect(await validateAgainstSchema(SCHEMA_PATH, value), label).toEqual([]);
}

async function rejected(value: unknown, label: string): Promise<void> {
  expect((await validateAgainstSchema(SCHEMA_PATH, value)).length, label).toBeGreaterThan(0);
}

const form = (record: Json): 'started' | 'finished' | 'correction' => (record.kind === 'started' ? 'started' : record.revision > 1 ? 'correction' : 'finished');

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The schema that `node` names, its `$ref` followed. */
function resolved(root: Json, node: Json): Json {
  return typeof node.$ref === 'string' ? resolved(root, root.$defs[node.$ref.replace('#/$defs/', '')] as Json) : node;
}

/** Each schema a value may follow at `node`: the branches of `oneOf`, `anyOf`, `allOf` and `if`/`then`/`else` with it. */
function branches(root: Json, node: Json): Json[] {
  const schemaNode = resolved(root, node);
  const nested = [...(schemaNode.oneOf ?? []), ...(schemaNode.anyOf ?? []), ...(schemaNode.allOf ?? []), schemaNode.then, schemaNode.else]
    .filter(isObject);
  return [schemaNode, ...nested.flatMap((branch) => branches(root, branch))];
}

interface Declared { strings: boolean; objects: boolean }

/** Every member the schema declares, as `a.b.c` with `*` for a name that the schema does not fix, and what it may hold. */
function declaredMembers(root: Json, node: Json, path: string, found: Map<string, Declared>): Map<string, Declared> {
  for (const branch of branches(root, node)) {
    if (path !== '') {
      const entry = found.get(path) ?? { strings: false, objects: false };
      entry.strings ||= branch.type === 'string' || typeof branch.const === 'string' || (branch.enum ?? []).some((value: unknown) => typeof value === 'string');
      entry.objects ||= branch.type === 'object';
      found.set(path, entry);
    }
    for (const [name, member] of Object.entries(branch.properties ?? {})) {
      if (member !== false) declaredMembers(root, member as Json, path === '' ? name : `${path}.${name}`, found);
    }
    if (isObject(branch.additionalProperties)) declaredMembers(root, branch.additionalProperties, `${path}.*`, found);
  }
  return found;
}

/** Every object and string of a record with its location: `keys` leads to it, `member` names it as `declaredMembers` does. */
interface Site { keys: string[]; member: string; value: unknown; map: boolean }

function sites(value: unknown, keys: string[] = [], member = ''): Site[] {
  // `tokens` and `toolCalls` are the objects whose names the schema does not fix.
  const map = member === 'tokens' || member === 'toolCalls';
  const own: Site = { keys, member, value, map };
  if (!isObject(value)) return [own];
  return [own, ...Object.entries(value).flatMap(([name, child]) => {
    const below = map ? '*' : name;
    return sites(child, [...keys, name], member === '' ? below : `${member}.${below}`);
  })];
}

function at(record: Json, keys: string[]): any {
  return keys.reduce((value: any, key) => value[key], record);
}

const FREE_TEXT: Array<[string, string]> = [
  ['a sentence', 'Please read the file and tell me what it says'],
  ['two lines', 'first\nsecond'],
  ['an absolute path', '/home/example/project/notes.txt'],
];

describe('the sdlc-run-record/v1 schema (WI-0373)', () => {
  // SDLC-TEST-CASE: WI-0373-10000000_TC-RECORDS-ACCEPTED
  it('WI-0373-10000000_TC-RECORDS-ACCEPTED validates the examples and the fixture records, which cover each kind of run', async () => {
    const document = await schema();
    expect(document.$id).toBe(SCHEMA_ID);
    expect(document.examples.length, 'the schema has examples').toBeGreaterThan(0);
    for (const [index, example] of (document.examples as Json[]).entries()) await accepted(example, `example ${index}`);

    const records = await fixtures();
    for (const [name, record] of records) await accepted(record, name);

    const all = [...records.values()];
    const finished = all.filter((record) => record.kind === 'finished');
    const calls = (record: Json): number[] => Object.values(record.toolCalls as Record<string, number>);
    const usages = (record: Json): Json[] => Object.values(record.tokens as Record<string, Json>);
    const kinds: Array<[string, boolean]> = [
      ['a finished run with tokens of two models and counts of two tools', finished.some((r) => isObject(r.tokens) && Object.keys(r.tokens).length === 2 && isObject(r.toolCalls) && Object.keys(r.toolCalls).length === 2)],
      ['a started run', all.some((r) => r.kind === 'started')],
      ['a start record taken from the transcript', all.some((r) => r.kind === 'started' && r.source === 'transcript')],
      ['a correction', all.some((r) => form(r) === 'correction')],
      ['a run closed by reconciliation', finished.some((r) => r.closedBy === 'reconciliation')],
      ['a finished run taken from the transcript', finished.some((r) => r.source === 'transcript')],
      ['unknown tokens and tool calls', finished.some((r) => r.tokens === 'unknown' && r.toolCalls === 'unknown')],
      ['counts that are zero', finished.some((r) => isObject(r.tokens) && isObject(r.toolCalls) && usages(r).length > 0 && calls(r).length > 0
        && usages(r).every((usage) => Object.values(usage).every((value) => value === 0)) && calls(r).every((value) => value === 0))],
      ['the source stock', all.some((r) => r.definition?.source === 'stock')],
      ['the source override', all.some((r) => r.definition?.source === 'override')],
      ['the source draft', all.some((r) => r.definition?.source === 'draft')],
      ['an experiment and variant', all.some((r) => r.experiment?.experimentId !== undefined && r.experiment?.variant !== undefined)],
      ['a run without a bundle', all.some((r) => r.bundle === 'none')],
      ['a run whose bundle is unknown', all.some((r) => r.bundle === 'unknown')],
      ['a run whose definition is unknown', all.some((r) => r.definition === 'unknown')],
      ...['score', 'accept', 'rebase', 'steward', 'stability-improver'].map((stage): [string, boolean] => [`a finished ${stage} run`, finished.some((r) => r.stage === stage)]),
      ['a scored work item', all.some((r) => isObject(r.workItem?.scores))],
      ['an unscored work item', all.some((r) => r.workItem?.scores === 'unscored')],
      ['a run without a work item', all.some((r) => r.workItem === 'none')],
    ];
    expect(kinds.filter(([, present]) => !present).map(([kind]) => kind), 'kinds of run without a fixture record').toEqual([]);
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0373-10000000_TC-CLOSED-NO-FREE-TEXT
  it('WI-0373-10000000_TC-CLOSED-NO-FREE-TEXT rejects an unknown member, free text and an absolute path everywhere in a record', async () => {
    const document = await schema();
    const records = await fixtures();
    const all = [...records.values()];

    const declared = declaredMembers(document, document, '', new Map());
    const occurring = all.flatMap((record) => sites(record));
    const missing: string[] = [];
    for (const [member, may] of declared) {
      const found = occurring.filter((site) => site.member === member);
      if (found.length === 0) missing.push(`${member} occurs in no fixture record`);
      else {
        if (may.strings && !found.some((site) => typeof site.value === 'string')) missing.push(`${member} never holds a string`);
        if (may.objects && !found.some((site) => isObject(site.value))) missing.push(`${member} never holds an object`);
      }
    }
    // Each form of a record declares its members itself, so each is looked for in a record of that form.
    for (const branch of branches(document, document).filter((node) => node.properties?.kind !== undefined && node.properties?.schema !== undefined)) {
      const name = branch.properties.kind.const === 'started' ? 'started' : branch.properties.revision.const === 1 ? 'finished' : 'correction';
      for (const [member, value] of Object.entries(branch.properties)) {
        if (value !== false && !all.some((record) => form(record) === name && Object.hasOwn(record, member))) missing.push(`${member} occurs in no ${name} record`);
      }
    }
    expect(missing).toEqual([]);

    for (const [name, record] of records) {
      await accepted(record, `${name} unchanged`);
      for (const site of sites(record)) {
        const where = `${name} at ${site.keys.join('.') || 'the root'}`;
        if (isObject(site.value) && !site.map) {
          await rejected(changed(record, (copy) => { at(copy, site.keys).note = 1; }), `${where}: an unknown member`);
        }
        const key = site.keys.at(-1)!;
        const parent = site.keys.slice(0, -1);
        if (typeof site.value === 'string') {
          for (const [label, value] of FREE_TEXT) {
            await rejected(changed(record, (copy) => { at(copy, parent)[key] = value; }), `${where}: ${label}`);
          }
        }
        if (site.map && isObject(site.value)) {
          for (const inner of Object.keys(site.value)) {
            for (const [label, value] of FREE_TEXT) {
              await rejected(changed(record, (copy) => {
                const target = at(copy, site.keys);
                target[value] = target[inner];
                delete target[inner];
              }), `${where}: the name ${inner} replaced by ${label}`);
            }
          }
        }
      }
    }
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0373-10000000_TC-RUN-CONTENT
  it('WI-0373-10000000_TC-RUN-CONTENT requires every fact of a finished run, and unknown is neither zero nor missing', async () => {
    const record = await fixture('finished-two-models');
    await accepted(record, 'the unchanged record');

    for (const member of ['runId', 'attempt', 'agent', 'stage', 'round', 'startedAt', 'endedAt', 'outcome', 'recordedAt', 'tokens', 'toolCalls']) {
      await rejected(without(record, member), `without ${member}`);
    }
    const [model] = Object.keys(record.tokens);
    for (const kind of TOKEN_KINDS) {
      await rejected(changed(record, (copy) => { delete copy.tokens[model!][kind]; }), `without ${kind}`);
    }
    for (const member of ['closedBy', 'source']) await rejected(without(record, member), `without ${member}`);

    for (const outcome of OUTCOMES) await accepted({ ...record, outcome }, `outcome ${outcome}`);
    for (const outcome of ['open', 'failed', 'unknown', '', null]) await rejected({ ...record, outcome }, `outcome ${String(outcome)}`);

    const [tool] = Object.keys(record.toolCalls);
    const tokenCount = (value: unknown): Json => changed(record, (copy) => { copy.tokens[model!].outputTokens = value; });
    const callCount = (value: unknown): Json => changed(record, (copy) => { copy.toolCalls[tool!] = value; });
    await accepted(tokenCount(0), 'a token count of zero');
    await accepted(callCount(0), 'a tool-call count of zero');
    for (const value of [-1, 1.5, '12', 'unknown', null]) {
      await rejected(tokenCount(value), `a token count of ${JSON.stringify(value)}`);
      await rejected(callCount(value), `a tool-call count of ${JSON.stringify(value)}`);
    }

    const unknown = { ...record, tokens: 'unknown', toolCalls: 'unknown' };
    const zero = changed(record, (copy) => {
      for (const usage of Object.values(copy.tokens as Record<string, Json>)) for (const key of Object.keys(usage)) usage[key] = 0;
      for (const key of Object.keys(copy.toolCalls)) copy.toolCalls[key] = 0;
    });
    const none = { ...record, tokens: {}, toolCalls: {} };
    await accepted(unknown, 'unknown tokens and tool calls');
    await accepted(zero, 'zero tokens and tool calls');
    await accepted(none, 'no model and no tool');
    expect(unknown.tokens).not.toEqual(zero.tokens);
    expect(unknown.tokens).not.toEqual(none.tokens);
    await rejected({ ...record, tokens: null }, 'tokens null');
    await rejected({ ...record, tokens: 0 }, 'tokens as the number 0');
    await rejected({ ...record, toolCalls: 'none' }, 'tool calls as another string');
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0373-10000000_TC-START-CORRECTION-VERSION
  it('WI-0373-10000000_TC-START-CORRECTION-VERSION holds a start record, a correction and the schema version to their own rules', async () => {
    const start = await fixture('started');
    const first = await fixture('finished-two-models');
    const correction = await fixture('correction-transcript-grew');
    for (const [label, record] of [['the start record', start], ['the first record', first], ['the correction', correction]] as const) await accepted(record, label);

    for (const member of ['endedAt', 'outcome', 'tokens', 'toolCalls']) {
      await rejected({ ...start, [member]: first[member] }, `a start record with ${member}`);
    }
    for (const member of ['runId', 'attempt', 'agent', 'stage', 'round', 'startedAt', 'recordedAt']) await rejected(without(start, member), `a start record without ${member}`);
    await rejected({ ...start, revision: 2, correction: { reason: 'evidence-found' } }, 'a start record marked as a correction');

    expect(correction.runId).toBe(first.runId);
    expect(correction.attempt).toBe(first.attempt);
    expect(correction.revision).toBeGreaterThan(first.revision);
    await rejected(without(correction, 'revision'), 'a correction without a revision');
    await rejected(changed(correction, (copy) => { delete copy.correction.reason; }), 'a correction without a reason');
    await rejected(without(correction, 'correction'), 'a higher revision that is not marked as a correction');
    await rejected({ ...correction, correction: { reason: 'it was wrong' } }, 'a reason outside the list');
    await rejected({ ...correction, correction: { reason: 'other' } }, 'another reason outside the list');
    await rejected({ ...correction, revision: first.revision }, 'a correction with the revision of a first record');
    await rejected({ ...first, correction: { reason: 'transcript-grew' } }, 'a first record marked as a correction');
    for (const member of Object.keys(first)) await rejected(without(correction, member), `a correction without ${member}`);

    for (const [label, record] of [['finished', first], ['start', start]] as const) {
      await rejected(without(record, 'schema'), `a ${label} record without a schema version`);
      await rejected({ ...record, schema: 'https://schemas.handschuh.dev/sdlc/run-record/v2' }, `a ${label} record of another version`);
    }
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0373-10000000_TC-DEFINITION
  it('WI-0373-10000000_TC-DEFINITION names the definition that ran, its source, its bundle and its experiment', async () => {
    for (const name of ['finished-two-models', 'started']) {
      const record = await fixture(name);
      await accepted(record, name);
      for (const source of ['stock', 'override', 'draft']) {
        await accepted(changed(record, (copy) => { copy.definition.source = source; }), `${name}: source ${source}`);
      }
      for (const source of ['unknown', 'development', '']) {
        await rejected(changed(record, (copy) => { copy.definition.source = source; }), `${name}: source ${source}`);
      }
      for (const member of ['digest', 'baseDigest', 'source']) {
        await rejected(changed(record, (copy) => { delete copy.definition[member]; }), `${name}: a definition without ${member}`);
      }
      for (const member of ['digest', 'baseDigest']) {
        for (const value of ['unknown', 'abc123', 'A'.repeat(64), 'g'.repeat(64), '1'.repeat(63)]) {
          await rejected(changed(record, (copy) => { copy.definition[member] = value; }), `${name}: ${member} ${value}`);
        }
      }
      await accepted({ ...record, definition: 'unknown' }, `${name}: an unknown definition`);
      await rejected(without(record, 'definition'), `${name}: no definition`);
      await rejected({ ...record, definition: {} }, `${name}: an empty definition`);

      for (const bundle of ['1.2.3-abcdefabcdef', 'none', 'unknown']) await accepted({ ...record, bundle }, `${name}: bundle ${bundle}`);
      for (const bundle of ['', 'stock', '1.2.3', 'abcdefabcdef', null]) await rejected({ ...record, bundle }, `${name}: bundle ${String(bundle)}`);
      await rejected(without(record, 'bundle'), `${name}: no bundle`);

      const experiment = { experimentId: 'example-experiment', variant: 'example-variant' };
      await accepted({ ...record, experiment }, `${name}: an experiment and its variant`);
      await rejected({ ...record, experiment: { experimentId: experiment.experimentId } }, `${name}: an experiment without a variant`);
      await rejected({ ...record, experiment: { variant: experiment.variant } }, `${name}: a variant without an experiment`);
    }
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0373-10000000_TC-WORK-ITEM-AND-SCORES
  it('WI-0373-10000000_TC-WORK-ITEM-AND-SCORES holds the opaque repository ID, and the work item with all scores or as unscored', async () => {
    for (const name of ['finished-two-models', 'started']) {
      const scored = await fixture(name);
      const unscored = changed(scored, (copy) => { copy.workItem.scores = 'unscored'; });
      const workItemless = { ...scored, workItem: 'none' };
      for (const [label, record] of [['scored', scored], ['unscored', unscored], ['without a work item', workItemless]] as const) {
        await accepted(record, `${name}: ${label}`);
        await rejected(without(record, 'workItem'), `${name}: ${label}, nothing said about the work item`);
      }

      for (const repositoryId of ['github.com/example/repository', 'https://github.com/example/repository.git', 'repository', '0123456789abcdef', '0123456789ABCDEF0123456789ABCDEF']) {
        await rejected({ ...scored, repositoryId }, `${name}: repository ID ${repositoryId}`);
      }
      await rejected(without(scored, 'repositoryId'), `${name}: no repository ID`);

      for (const score of SCORES) {
        for (const level of LEVELS) await accepted(changed(scored, (copy) => { copy.workItem.scores[score] = level; }), `${name}: ${score} ${level}`);
        for (const level of ['low', 'unknown', 'unscored', '', 3]) {
          await rejected(changed(scored, (copy) => { copy.workItem.scores[score] = level; }), `${name}: ${score} ${level}`);
        }
        await rejected(changed(scored, (copy) => { delete copy.workItem.scores[score]; }), `${name}: without ${score}`);
      }
      await rejected(changed(scored, (copy) => { copy.workItem.scores = {}; }), `${name}: no score and not unscored`);
      await rejected(changed(scored, (copy) => { delete copy.workItem.scores; }), `${name}: neither scores nor unscored`);
      await rejected(changed(scored, (copy) => { copy.workItem.scores.unscored = true; }), `${name}: scores and the statement that it is unscored`);
      await rejected(changed(scored, (copy) => { copy.workItem.unscored = true; }), `${name}: scores beside the statement that it is unscored`);
      await rejected(changed(unscored, (copy) => { copy.workItem.risk = 'high'; }), `${name}: unscored with a score`);
      for (const record of [scored, unscored]) {
        await rejected(changed(record, (copy) => { delete copy.workItem.id; }), `${name}: a work item without its ID`);
      }
    }
  }, TIMEOUT);
});
