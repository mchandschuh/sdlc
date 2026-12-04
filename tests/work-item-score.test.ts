import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { validateAgainstSchema } from '../src/core/work-item-validation.js';

// WI-0294: the score record `.docs/work-items/<ID>/work-item-score.json` (schema work-item-score/v1) that
// sdlc-work-item-scorer commits on the planning branch. Every fixture is an in-memory value; nothing is read from this
// repository's own `.docs` data.

const SCHEMA_PATH = 'work-item-score/v1/work-item-score.schema.json';
const SCHEMA_ID = 'https://schemas.handschuh.dev/sdlc/work-item-score/v1';
const LEVELS = ['routine', 'moderate', 'high'] as const;

type Json = Record<string, any>;

function score(level: string = 'routine'): Json {
  return { level, rationale: `Rated ${level} by the test.` };
}

/** FIX-SCORE-RECORD: a complete record with the three default keys, every property present. */
function record(): Json {
  return {
    schema: SCHEMA_ID, workItemId: 'WI-0294', scoredBy: 'sdlc-work-item-scorer', scoredAt: '2026-12-03T12:00:00Z',
    scores: { complexity: score('routine'), risk: score('moderate'), levelOfEffort: score('high') },
  };
}

function without(source: Json, key: string): Json {
  const { [key]: _removed, ...rest } = source;
  return rest;
}

describe('the work-item-score/v1 schema (WI-0294)', () => {
  // SDLC-TEST-CASE: WI-0294-10000000_TC-SCHEMA-ACCEPTS
  it('WI-0294-10000000_TC-SCHEMA-ACCEPTS validates its own examples, each level of each default key, and a record with a custom key', async () => {
    const schema = JSON.parse(await readFile(join(process.cwd(), 'schemas', SCHEMA_PATH), 'utf8')) as Json;
    expect(schema.$id).toBe(SCHEMA_ID);
    expect(schema.examples.length, 'the schema has examples').toBeGreaterThan(0);
    for (const [index, example] of (schema.examples as Json[]).entries()) {
      expect(await validateAgainstSchema(SCHEMA_PATH, example), `example ${index}`).toEqual([]);
    }

    expect(await validateAgainstSchema(SCHEMA_PATH, record()), 'the complete record').toEqual([]);
    for (const key of ['complexity', 'risk', 'levelOfEffort']) {
      for (const level of LEVELS) {
        const value = record();
        value.scores[key] = score(level);
        expect(await validateAgainstSchema(SCHEMA_PATH, value), `${key} ${level}`).toEqual([]);
      }
    }
    for (const level of LEVELS) {
      const custom = record();
      custom.scores.securityImpact = score(level);
      expect(await validateAgainstSchema(SCHEMA_PATH, custom), `custom key securityImpact ${level}`).toEqual([]);
    }
    const many = record();
    Object.assign(many.scores, { dataMigration: score('high'), a: score('routine'), reviewEffort2: score('moderate') });
    expect(await validateAgainstSchema(SCHEMA_PATH, many), 'several custom keys').toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0294-10000000_TC-SCHEMA-REJECTS
  it('WI-0294-10000000_TC-SCHEMA-REJECTS rejects each defect of a record: a missing default key, a bad level, a bad rationale, a bad key or a wrong shape', async () => {
    const variants: Array<[string, Json | string | number | null]> = [];
    for (const key of ['complexity', 'risk', 'levelOfEffort']) {
      const value = record();
      delete value.scores[key];
      variants.push([`without ${key}`, value]);
    }
    for (const level of ['low', 'Routine', 'medium', '', 1, null] as const) {
      const value = record();
      value.scores.complexity = { level, rationale: 'x' };
      variants.push([`level ${JSON.stringify(level)}`, value]);
    }
    for (const [label, rationale] of [['empty', ''], ['a number', 3], ['null', null]] as const) {
      const value = record();
      value.scores.risk = { level: 'routine', rationale };
      variants.push([`rationale ${label}`, value]);
    }
    const missingRationale = record();
    missingRationale.scores.risk = { level: 'routine' };
    variants.push(['no rationale', missingRationale]);
    const missingLevel = record();
    missingLevel.scores.risk = { rationale: 'x' };
    variants.push(['no level', missingLevel]);
    const extraProperty = record();
    extraProperty.scores.levelOfEffort = { ...score('routine'), weight: 3 };
    variants.push(['a score with another property', extraProperty]);
    for (const name of ['Risk Score', 'risk-score', 'Risk', '1risk', '_risk', 'risk_score', '']) {
      const value = record();
      value.scores[name] = score('routine');
      variants.push([`key ${JSON.stringify(name)}`, value]);
    }
    const badCustom = record();
    badCustom.scores.securityImpact = { level: 'low', rationale: 'x' };
    variants.push(['a custom key with a bad level', badCustom]);
    for (const [label, scores] of [['a string', 'routine'], ['an array', []], ['null', null], ['a number', 3]] as const) {
      variants.push([`scores is ${label}`, { ...record(), scores }]);
    }
    for (const key of ['schema', 'workItemId', 'scoredBy', 'scoredAt', 'scores']) variants.push([`without ${key}`, without(record(), key)]);
    variants.push(['a further top-level member', { ...record(), note: 'x' }]);
    variants.push(['a wrong schema identifier', { ...record(), schema: 'https://schemas.handschuh.dev/sdlc/work-item-score/v2' }]);
    for (const id of ['wi-0294', 'WI0294', 'WI-', '294', '', 'WI-0294 ', 3]) variants.push([`workItemId ${JSON.stringify(id)}`, { ...record(), workItemId: id }]);
    variants.push(['an empty scoredBy', { ...record(), scoredBy: '' }]);
    variants.push(['not an object', 'a string']);
    variants.push(['null', null]);

    for (const [label, value] of variants) {
      expect((await validateAgainstSchema(SCHEMA_PATH, value)).length, label).toBeGreaterThan(0);
    }
    expect(await validateAgainstSchema(SCHEMA_PATH, record()), 'the base record is valid, so each variant fails for its defect').toEqual([]);
  });
});
