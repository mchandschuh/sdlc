/**
 * Test declarations found in the text of a JavaScript or TypeScript test file, for `sdlc work-item trace`.
 *
 * Nothing is compiled, imported, or run: a small tokenizer skips comments, string literals, template literals
 * (with their substitutions), and regular-expression literals, and the calls are read from the token stream.
 *
 * A test is a call of the bare identifier `it` or `test` (not a property such as `x.test`), directly or through a
 * chain of property accesses and calls such as `it.each(table)`, `it.skip`, or `it.runIf(condition)`, whose first
 * argument is a string literal or a template literal without substitutions. Its title is that literal's text as
 * written in the source, with its escape sequences decoded as JavaScript decodes them (`'repository\'s'` is the
 * title `repository's`, the name a test runner reports), and with `it.each` placeholders such as `%s` or `$name`
 * kept as written, not expanded. `describe` calls are found the same way; the describe calls whose argument list encloses a
 * test give its full name, their titles outermost first followed by the test's title, joined by single spaces.
 * The line of a test is the line of its `it` or `test` identifier, where its call starts.
 */

export interface TestDeclaration {
  /** The title literal's text as written in the source, with its escape sequences decoded. */
  readonly title: string;
  /** The titles of the enclosing describe calls, outermost first, and the title, joined by single spaces. */
  readonly fullName: string;
  /** The 1-based line of the `it` or `test` identifier that starts the call. */
  readonly line: number;
}

type TokenKind = 'identifier' | 'string' | 'template' | 'number' | 'punctuator';

interface Token {
  readonly kind: TokenKind;
  /** Identifier name, punctuator, or literal text between the delimiters. */
  readonly text: string;
  readonly offset: number;
  /** Template literals only: whether the literal has a `${...}` substitution. */
  readonly substitutions: boolean;
}

const REGEX_KEYWORDS = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await']);
const IDENTIFIER_START = /[\p{ID_Start}$_]/u;
const IDENTIFIER_PART = /[\p{ID_Continue}$‌‍]/u;
const TEST_CALLEES = new Set(['it', 'test']);

const SINGLE_ESCAPES: Readonly<Record<string, string>> = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', '0': '\0' };

/** The value of a string or template literal's text: escape sequences decoded, everything else as written. */
function decodeEscapes(text: string): string {
  return text.replace(/\\(?:u\{([0-9A-Fa-f]+)\}|u([0-9A-Fa-f]{4})|x([0-9A-Fa-f]{2})|(\r\n|[\s\S]))/gu, (_match, codePoint: string | undefined, unit: string | undefined, byte: string | undefined, other: string | undefined) => {
    if (codePoint !== undefined) {
      const value = Number.parseInt(codePoint, 16);
      return value <= 0x10ffff ? String.fromCodePoint(value) : '';
    }
    if (unit !== undefined) return String.fromCharCode(Number.parseInt(unit, 16));
    if (byte !== undefined) return String.fromCharCode(Number.parseInt(byte, 16));
    if (other === '\n' || other === '\r\n' || other === '\r' || other === '\u2028' || other === '\u2029') return '';
    return SINGLE_ESCAPES[other!] ?? other!;
  });
}

/** Whether a `/` after `previous` starts a regular-expression literal rather than a division. */
function regexAllowed(previous: Token | null): boolean {
  if (previous === null) return true;
  if (previous.kind === 'identifier') return REGEX_KEYWORDS.has(previous.text);
  if (previous.kind !== 'punctuator') return false;
  return previous.text !== ')' && previous.text !== ']' && previous.text !== '}';
}

class Lexer {
  constructor(private readonly source: string) {}

  /**
   * Tokenize from `position`. When `nested` is true the code is a template substitution: lexing stops after the
   * `}` that closes it and returns the position after it. Tokens are appended to `tokens` when it is not null.
   */
  lex(position: number, nested: boolean, tokens: Token[] | null): number {
    const source = this.source;
    let depth = 0;
    let previous: Token | null = null;
    const push = (token: Token): void => {
      previous = token;
      tokens?.push(token);
    };
    let index = position;
    while (index < source.length) {
      const char = source[index]!;
      const next = source[index + 1];
      if (char === ' ' || char === '\t' || char === '\n' || char === '\r' || char === '\f' || char === '\v' || char === ' ' || char === '﻿') {
        index += 1;
        continue;
      }
      if (char === '/' && next === '/') {
        const end = source.indexOf('\n', index);
        index = end < 0 ? source.length : end;
        continue;
      }
      if (char === '/' && next === '*') {
        const end = source.indexOf('*/', index + 2);
        index = end < 0 ? source.length : end + 2;
        continue;
      }
      if (char === '\'' || char === '"') {
        let end = index + 1;
        while (end < source.length && source[end] !== char && source[end] !== '\n') end += source[end] === '\\' ? 2 : 1;
        push({ kind: 'string', text: source.slice(index + 1, Math.min(end, source.length)), offset: index, substitutions: false });
        index = end + 1;
        continue;
      }
      if (char === '`') {
        const start = index;
        let end = index + 1;
        let substitutions = false;
        while (end < source.length && source[end] !== '`') {
          if (source[end] === '\\') end += 2;
          else if (source[end] === '$' && source[end + 1] === '{') {
            substitutions = true;
            end = this.lex(end + 2, true, null);
          } else end += 1;
        }
        push({ kind: 'template', text: source.slice(start + 1, Math.min(end, source.length)), offset: start, substitutions });
        index = end + 1;
        continue;
      }
      if (char === '/' && regexAllowed(previous)) {
        let end = index + 1;
        let inClass = false;
        while (end < source.length && source[end] !== '\n') {
          const current = source[end];
          if (current === '\\') { end += 2; continue; }
          if (current === '[') inClass = true;
          else if (current === ']') inClass = false;
          else if (current === '/' && !inClass) break;
          end += 1;
        }
        end += 1;
        while (end < source.length && IDENTIFIER_PART.test(source[end]!)) end += 1;
        // A regular expression is a value, like a number: a following `/` divides.
        push({ kind: 'number', text: source.slice(index, end), offset: index, substitutions: false });
        index = end;
        continue;
      }
      if (IDENTIFIER_START.test(char)) {
        let end = index + 1;
        while (end < source.length && IDENTIFIER_PART.test(source[end]!)) end += 1;
        push({ kind: 'identifier', text: source.slice(index, end), offset: index, substitutions: false });
        index = end;
        continue;
      }
      if (char >= '0' && char <= '9') {
        let end = index + 1;
        while (end < source.length && /[0-9A-Za-z_.]/u.test(source[end]!)) end += 1;
        push({ kind: 'number', text: source.slice(index, end), offset: index, substitutions: false });
        index = end;
        continue;
      }
      if (char === '{') depth += 1;
      if (char === '}') {
        if (nested && depth === 0) return index + 1;
        depth -= 1;
      }
      if (char === '?' && next === '.' && !/[0-9]/u.test(source[index + 2] ?? '')) {
        push({ kind: 'punctuator', text: '?.', offset: index, substitutions: false });
        index += 2;
        continue;
      }
      push({ kind: 'punctuator', text: char, offset: index, substitutions: false });
      index += 1;
    }
    return source.length;
  }
}

function lineStarts(source: string): number[] {
  const starts = [0];
  for (let index = 0; index < source.length; index += 1) if (source[index] === '\n') starts.push(index + 1);
  return starts;
}

function lineAt(starts: readonly number[], offset: number): number {
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (starts[middle]! <= offset) low = middle;
    else high = middle - 1;
  }
  return low + 1;
}

interface Call {
  readonly callee: string;
  readonly title: string;
  readonly identifierIndex: number;
  readonly openIndex: number;
  readonly closeIndex: number;
}

const isPunctuator = (token: Token | undefined, text: string): boolean => token?.kind === 'punctuator' && token.text === text;

/** Every test declaration in `source`, in source order. */
export function findTestDeclarations(source: string): TestDeclaration[] {
  const tokens: Token[] = [];
  new Lexer(source).lex(0, false, tokens);

  const closing = new Map<number, number>();
  const open: number[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    if (isPunctuator(tokens[index], '(')) open.push(index);
    else if (isPunctuator(tokens[index], ')') && open.length > 0) closing.set(open.pop()!, index);
  }

  const calls: Call[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.kind !== 'identifier' || !(TEST_CALLEES.has(token.text) || token.text === 'describe')) continue;
    const before = tokens[index - 1];
    if (isPunctuator(before, '.') || isPunctuator(before, '?.')) continue;
    let cursor = index + 1;
    while (cursor < tokens.length) {
      const current = tokens[cursor]!;
      if ((isPunctuator(current, '.') || isPunctuator(current, '?.')) && tokens[cursor + 1]?.kind === 'identifier') {
        cursor += 2;
        continue;
      }
      if (current.kind === 'template') {
        cursor += 1;
        continue;
      }
      if (!isPunctuator(current, '(')) break;
      const first = tokens[cursor + 1];
      const after = tokens[cursor + 2];
      const literal = first !== undefined && (first.kind === 'string' || (first.kind === 'template' && !first.substitutions));
      if (literal && (isPunctuator(after, ',') || isPunctuator(after, ')'))) {
        calls.push({ callee: token.text, title: decodeEscapes(first.text), identifierIndex: index, openIndex: cursor, closeIndex: closing.get(cursor) ?? tokens.length });
        break;
      }
      const close = closing.get(cursor);
      if (close === undefined) break;
      cursor = close + 1;
    }
  }

  const starts = lineStarts(source);
  const describes = calls.filter((call) => call.callee === 'describe');
  return calls.filter((call) => TEST_CALLEES.has(call.callee)).map((call) => {
    const enclosing = describes
      .filter((outer) => outer.openIndex < call.identifierIndex && call.identifierIndex < outer.closeIndex)
      .sort((left, right) => left.openIndex - right.openIndex);
    return {
      title: call.title,
      fullName: [...enclosing.map((outer) => outer.title), call.title].join(' '),
      line: lineAt(starts, tokens[call.identifierIndex]!.offset),
    };
  });
}
