import { describe, expect, it } from 'vitest';
import { InvalidYamlDocumentError, parseSingleYamlDocument, parseYaml } from '../src/core/yaml-source.js';

// src/core/yaml-source.ts remembers parsed texts; nothing a caller does may show in what another caller gets.
describe('parsed YAML remembered by its text', () => {
  it.each([['parseYaml', parseYaml], ['parseSingleYamlDocument', parseSingleYamlDocument]] as const)('%s gives every caller its own value, and a changed text its new value', (_name, parse) => {
    const source = 'task:\n  status: planned\n  paths: [a, b]\n';
    const first = parse(source) as { task: { status: string; paths: string[] } };
    first.task.status = 'changed by a caller';
    first.task.paths.push('c');
    expect(parse(source)).toEqual({ task: { status: 'planned', paths: ['a', 'b'] } });
    expect(parse(source.replace('planned', 'changed'))).toEqual({ task: { status: 'changed', paths: ['a', 'b'] } });
    for (let index = 0; index < 200; index += 1) expect(parse(`n: ${index}\n`)).toEqual({ n: index });
    expect(parse(source)).toEqual({ task: { status: 'planned', paths: ['a', 'b'] } });
  });

  it('refuses an invalid text every time it is given', () => {
    for (const source of ['a: 1\na: 2\n', 'a: 1\n---\nb: 2\n', 'a: [1\n']) {
      for (let time = 0; time < 2; time += 1) expect(() => parseSingleYamlDocument(source), source).toThrow(InvalidYamlDocumentError);
    }
    for (let time = 0; time < 2; time += 1) expect(() => parseYaml('a: [1\n')).toThrow();
  });
});
