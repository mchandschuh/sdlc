import { describe, expect, it } from 'vitest';
import { parseDataPath, selectDataPath } from '../src/core/data-path.js';

/** A fresh in-memory document per call, so no test can observe another test's mutation. */
function document(): Record<string, unknown> {
  return {
    'a/b': 'slash-key',
    'a~b': 'tilde-key',
    '~1': 'escaped-escape-key',
    nested: { 'x/y': { leaf: 'nested-leaf' } },
    kinds: {
      object: { b: 2, a: { z: true, list: [3, 1, 2] } },
      array: ['z', 1, null, { k: 'v' }],
      string: 'text',
      number: 42.5,
      boolean: false,
      null: null,
    },
    ordered: [
      { id: 'C', unused: { deep: [1, 2] } },
      { id: 'A', unused: 'keep' },
      { id: 'B', extra: null },
    ],
    empty: [],
    emptyObject: {},
    nothing: null,
    scalars: { s: 'text', n: 1, f: false, z: null },
    arr: [{ x: 1 }, { x: 2 }],
  };
}

describe('exact data path reader', () => {
  // SDLC-TEST-CASE: WI-0045-10000000_TC-ESCAPED-PATH
  it('WI-0045-10000000_TC-ESCAPED-PATH resolves literal keys with JSON Pointer escapes', () => {
    const source = document();
    expect(selectDataPath(source, '/a~1b')).toEqual({ found: true, value: 'slash-key' });
    expect(selectDataPath(source, '/a~0b')).toEqual({ found: true, value: 'tilde-key' });
    // `~01` decodes to `~1`, not `/`: `~1` is decoded before `~0`.
    expect(selectDataPath(source, '/~01')).toEqual({ found: true, value: 'escaped-escape-key' });
    expect(selectDataPath(source, '/nested/x~1y/leaf')).toEqual({ found: true, value: 'nested-leaf' });
    const parsed = parseDataPath('/nested/x~1y/a~0b');
    expect(parsed).toEqual({ valid: true, path: '/nested/x~1y/a~0b', segments: ['nested', 'x/y', 'a~b'] });

    for (const malformed of ['/a~', '/~', '/~2', '/a~2b', '/nested/x~y']) {
      const result = selectDataPath(source, malformed);
      expect(result.found, malformed).toBe(false);
      if (result.found) continue;
      expect(result.finding.kind, malformed).toBe('invalid-path');
      expect(result.finding.path, malformed).toBe(malformed);
      expect(result.finding.message, malformed).toContain(`"${malformed}"`);
      expect(result.finding.message, malformed).toContain('escape');
    }
  });

  // SDLC-TEST-CASE: WI-0045-10000000_TC-VALUE-TYPES
  it('WI-0045-10000000_TC-VALUE-TYPES preserves object array scalar boolean and null values', () => {
    const source = document();
    const kinds = source.kinds as Record<string, unknown>;
    const expectations: Array<[string, unknown, string]> = [
      ['/kinds/object', kinds.object, 'object'],
      ['/kinds/array', kinds.array, 'array'],
      ['/kinds/string', 'text', 'string'],
      ['/kinds/number', 42.5, 'number'],
      ['/kinds/boolean', false, 'boolean'],
      ['/kinds/null', null, 'null'],
    ];
    for (const [path, expected, kind] of expectations) {
      const result = selectDataPath(source, path);
      expect(result, path).toEqual({ found: true, value: expected });
      if (!result.found) continue;
      const actualKind = result.value === null ? 'null' : Array.isArray(result.value) ? 'array' : typeof result.value;
      expect(actualKind, path).toBe(kind);
    }
    const object = selectDataPath(source, '/kinds/object');
    expect(object.found && object.value).toBe(kinds.object);
    expect(object.found && JSON.stringify(object.value)).toBe('{"b":2,"a":{"z":true,"list":[3,1,2]}}');
  });

  // SDLC-TEST-CASE: WI-0045-10000000_TC-ORDER-REPEATABILITY
  it('WI-0045-10000000_TC-ORDER-REPEATABILITY preserves order and repeats deterministically', () => {
    const source = document();
    const serialized = Array.from({ length: 5 }, () => {
      const result = selectDataPath(source, '/ordered');
      expect(result.found).toBe(true);
      return JSON.stringify(result.found ? result.value : undefined, null, 2);
    });
    expect(new Set(serialized).size).toBe(1);
    const parsed = JSON.parse(serialized[0]!) as Array<Record<string, unknown>>;
    expect(parsed.map((entry) => entry.id)).toEqual(['C', 'A', 'B']);
    expect(parsed).toEqual(source.ordered);
    expect(Object.keys(parsed[0]!)).toEqual(['id', 'unused']);
    expect(parsed[2]).toEqual({ id: 'B', extra: null });
    // A fresh document with the same content yields byte-identical output.
    const again = selectDataPath(document(), '/ordered');
    expect(JSON.stringify(again.found ? again.value : undefined, null, 2)).toBe(serialized[0]);
  });

  // SDLC-TEST-CASE: WI-0045-10000000_TC-EMPTY-NULL
  it('WI-0045-10000000_TC-EMPTY-NULL returns present empty arrays and null values without fabrication', () => {
    const source = document();
    expect(selectDataPath(source, '/empty')).toEqual({ found: true, value: [] });
    expect(selectDataPath(source, '/emptyObject')).toEqual({ found: true, value: {} });
    expect(selectDataPath(source, '/nothing')).toEqual({ found: true, value: null });
    const absent = selectDataPath(source, '/absent');
    expect(absent.found).toBe(false);
    expect(absent).not.toHaveProperty('value');
    if (absent.found) return;
    expect(absent.finding.kind).toBe('missing-path');
    expect(absent.finding.path).toBe('/absent');
    expect(absent.finding.message).toContain('"/absent"');
  });

  // SDLC-TEST-CASE: WI-0045-10000000_TC-UNSAFE-PATH
  it('WI-0045-10000000_TC-UNSAFE-PATH rejects executable recursive wildcard and prototype paths', () => {
    const globals = globalThis as Record<string, unknown>;
    const source = document();
    const before = structuredClone(source);
    const unsafe = [
      '',
      'kinds',
      'kinds/string',
      '$.kinds',
      '$..kinds',
      '*',
      '/*',
      '/kinds/*',
      '/**',
      '/kinds/**/string',
      '/..',
      '/kinds/../a~1b',
      '/.',
      '/kinds[0]',
      '/kinds/array[0]',
      '/kinds[?(@.string)]',
      '/kinds?string',
      '/@kinds',
      '/(globalThis.wi0045Executed=1)',
      '/__proto__',
      '/__proto__/polluted',
      '/constructor',
      '/constructor/prototype',
      '/kinds/prototype',
      '/~',
      '/~2',
      '//kinds',
      '/kinds/',
    ];
    for (const path of unsafe) {
      const parsed = parseDataPath(path);
      expect(parsed.valid, path).toBe(false);
      const result = selectDataPath(source, path);
      expect(result.found, path).toBe(false);
      if (result.found) continue;
      expect(result.finding.kind, path).toBe('invalid-path');
      expect(result.finding.path, path).toBe(path);
      expect(result.finding.message, path).toContain(`"${path}"`);
    }
    for (const value of [undefined, null, 7, ['/kinds'], { path: '/kinds' }]) {
      const parsed = parseDataPath(value);
      expect(parsed.valid).toBe(false);
    }
    expect(globals.wi0045Executed).toBeUndefined();
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.getPrototypeOf(source)).toBe(Object.prototype);
    expect(source).toEqual(before);
    // A key that is not own data is missing, never inherited: `toString` exists on every object's prototype.
    const inherited = selectDataPath(source, '/toString');
    expect(inherited.found).toBe(false);
    if (!inherited.found) expect(inherited.finding.kind).toBe('missing-path');
  });

  // SDLC-TEST-CASE: WI-0045-10000000_TC-SCALAR-ARRAY-BOUNDARY
  it('WI-0045-10000000_TC-SCALAR-ARRAY-BOUNDARY rejects scalar continuation and unsupported array traversal', () => {
    const source = document();
    const boundaries = [
      '/scalars/s/length',
      '/scalars/s/0',
      '/scalars/n/x',
      '/scalars/f/x',
      '/scalars/z/x',
      '/arr/length',
      '/arr/-',
    ];
    for (const path of boundaries) {
      let result: ReturnType<typeof selectDataPath> | undefined;
      expect(() => { result = selectDataPath(source, path); }, path).not.toThrow();
      expect(result?.found, path).toBe(false);
      if (!result || result.found) continue;
      expect(result.finding.kind, path).toBe('boundary');
      expect(result.finding.path, path).toBe(path);
      expect(result.finding.message, path).toContain(`"${path}"`);
      expect(result).not.toHaveProperty('value');
    }
    const array = selectDataPath(source, '/arr/length');
    if (!array.found) expect(array.finding.message).toContain('array');
    // The array itself is still selectable as a whole value.
    expect(selectDataPath(source, '/arr')).toEqual({ found: true, value: [{ x: 1 }, { x: 2 }] });
  });
});

describe('array index selection in data paths', () => {
  // SDLC-TEST-CASE: WI-0238-10000000_TC-INDEX-SELECT
  it('WI-0238-10000000_TC-INDEX-SELECT selects array elements by index and continues traversal from them', () => {
    const source = document();
    const selections: Array<readonly [string, unknown]> = [
      ['/arr/0', { x: 1 }],
      ['/arr/1/x', 2],
      ['/kinds/array/0', 'z'],
      ['/kinds/array/1', 1],
      ['/kinds/array/2', null],
      ['/kinds/array/3', { k: 'v' }],
      ['/kinds/array/3/k', 'v'],
      ['/kinds/object/a/list/2', 2],
      ['/ordered/0/unused/deep/1', 2],
      ['/ordered/2/extra', null],
    ];
    for (const [path, expected] of selections) {
      expect(selectDataPath(source, path), path).toEqual({ found: true, value: expected });
    }
    // A digit segment at an object still selects the object's own property of that name.
    const withDigits = { ...document(), digits: { 0: 'zero', 10: 'ten', list: ['a', 'b'] } };
    expect(selectDataPath(withDigits, '/digits/0')).toEqual({ found: true, value: 'zero' });
    expect(selectDataPath(withDigits, '/digits/10')).toEqual({ found: true, value: 'ten' });
    expect(selectDataPath(withDigits, '/digits/list/1')).toEqual({ found: true, value: 'b' });
    // The array itself stays selectable as a whole, and the document is not changed.
    expect(selectDataPath(source, '/arr')).toEqual({ found: true, value: [{ x: 1 }, { x: 2 }] });
    expect(source).toEqual(document());
  });

  // SDLC-TEST-CASE: WI-0238-10000000_TC-INDEX-OUT-OF-RANGE
  it('WI-0238-10000000_TC-INDEX-OUT-OF-RANGE reports an index past the end of an array as a missing path', () => {
    const source = document();
    for (const path of ['/arr/2', '/arr/2/x', '/arr/99', '/empty/0', '/kinds/array/4']) {
      const result = selectDataPath(source, path);
      expect(result.found, path).toBe(false);
      if (result.found) continue;
      expect(result.finding.kind, path).toBe('missing-path');
      expect(result.finding.path, path).toBe(path);
      expect(result.finding.message, path).toContain(`"${path}"`);
      expect(result, path).not.toHaveProperty('value');
    }
  });

  // SDLC-TEST-CASE: WI-0238-10000000_TC-NON-INDEX-AT-ARRAY
  it('WI-0238-10000000_TC-NON-INDEX-AT-ARRAY reports a segment at an array that is not an array index as a boundary that names indexing', () => {
    const source = document();
    const paths = ['/arr/acceptanceCriteria', '/arr/length', '/arr/-', '/arr/01', '/arr/-1'];
    for (const path of paths) {
      const result = selectDataPath(source, path);
      expect(result.found, path).toBe(false);
      if (result.found) continue;
      expect(result.finding.kind, path).toBe('boundary');
      expect(result.finding.path, path).toBe(path);
      expect(result.finding.message, path).toContain(`"${path}"`);
      expect(result.finding.message, path).toContain('"/arr"');
      expect(result.finding.message, path).toContain('index');
      expect(result.finding.message, path).not.toContain('array traversal is not supported');
      expect(result, path).not.toHaveProperty('value');
    }
    // `length` is not the array's length and `01` is not element 1.
    expect(selectDataPath(source, '/arr/length').found).toBe(false);
    expect(selectDataPath(source, '/arr/01').found).toBe(false);
    // Strings, numbers and null still end traversal.
    expect(selectDataPath(source, '/scalars/s/0').found).toBe(false);
  });
});
