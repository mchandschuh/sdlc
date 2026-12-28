/**
 * Test methods found in the text of a C# test file, for `sdlc work-item trace`.
 *
 * Nothing is compiled or run: a small tokenizer skips comments, preprocessor directive lines and character
 * literals, keeps every string literal (regular, verbatim, interpolated and raw) as one token, and the methods are
 * read from the token stream.
 *
 * A test is a method that carries an NUnit `[Test]`, `[TestCase]` or `[TestCaseSource]`, an xUnit `[Fact]` or
 * `[Theory]`, or an MSTest `[TestMethod]` attribute, written with or without a namespace and the `Attribute`
 * suffix, alone in its brackets or beside other attributes. Its `TestName` and `DisplayName` strings are the values
 * of the named arguments of those names in any attribute of the method, when a value is one string literal or string
 * literals joined by `+`; another value, such as a constant's name, is not a string. The line of a test is the line
 * of the first attribute of the method. Attributes of a class are not attributes of its methods.
 */

export interface CSharpTestDeclaration {
  /** The method name. */
  readonly name: string;
  /** The values of the method's `TestName` strings, in source order. */
  readonly testNames: readonly string[];
  /** The values of the method's `DisplayName` strings, in source order. */
  readonly displayNames: readonly string[];
  /** The 1-based line of the method's first attribute. */
  readonly line: number;
}

interface Token {
  readonly kind: 'identifier' | 'string' | 'other' | 'punctuator';
  /** Identifier name or punctuator; empty for a literal or a number. */
  readonly text: string;
  readonly offset: number;
  /** String literals only: its value, or null when it has interpolation holes. */
  readonly value: string | null;
  /** Identifiers only: written with `@`, so it is not a keyword. */
  readonly verbatim: boolean;
}

const TEST_ATTRIBUTES = new Set(['Test', 'TestCase', 'TestCaseSource', 'Fact', 'Theory', 'TestMethod']);
/** Reserved words that may stand before the `(` of a tuple return type, so they are never a method name. */
const MODIFIERS = new Set(['public', 'private', 'protected', 'internal', 'static', 'virtual', 'override', 'sealed', 'abstract', 'extern', 'unsafe', 'new', 'ref', 'readonly']);
/** Reserved words that start a declaration that is not a method. */
const NOT_A_METHOD = new Set(['class', 'struct', 'interface', 'enum', 'delegate', 'event', 'operator', 'namespace']);

const IDENTIFIER_START = /[\p{ID_Start}_]/u;
const IDENTIFIER_PART = /[\p{ID_Continue}‌‍]/u;
const SINGLE_ESCAPES: Readonly<Record<string, string>> = { '0': '\0', a: '\x07', b: '\b', e: '\x1b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' };

function decodeEscapes(text: string): string {
  return text.replace(/\\(?:U([0-9A-Fa-f]{8})|u([0-9A-Fa-f]{4})|x([0-9A-Fa-f]{1,4})|([\s\S]))/gu, (_match, long: string | undefined, unit: string | undefined, hex: string | undefined, other: string | undefined) => {
    if (long !== undefined) {
      const value = Number.parseInt(long, 16);
      return value <= 0x10ffff ? String.fromCodePoint(value) : '';
    }
    const code = unit ?? hex;
    if (code !== undefined) return String.fromCharCode(Number.parseInt(code, 16));
    return SINGLE_ESCAPES[other!] ?? other!;
  });
}

/** The length of the run of `char` that starts at `index`. */
function runLength(source: string, index: number, char: string): number {
  let end = index;
  while (source[end] === char) end += 1;
  return end - index;
}

/** A raw string's value: of a multi-line one, the lines between the delimiter lines without the closing indentation. */
function rawValue(content: string): string {
  const lines = content.split(/\r?\n/u);
  if (lines.length < 3 || lines[0]!.trim() !== '') return content;
  const indentation = lines[lines.length - 1]!;
  return lines.slice(1, -1).map((line) => line.startsWith(indentation) ? line.slice(indentation.length) : line).join('\n');
}

class Lexer {
  constructor(private readonly source: string) {}

  /**
   * Tokenize from `position`. When `hole` is true the code is an interpolation hole: lexing stops after the `}`
   * that closes it and returns the position after it. Tokens are appended to `tokens` when it is not null.
   */
  lex(position: number, hole: boolean, tokens: Token[] | null): number {
    const source = this.source;
    let depth = 0;
    let index = position;
    const push = (kind: Token['kind'], text: string, offset: number, value: string | null = null, verbatim = false): void => {
      tokens?.push({ kind, text, offset, value, verbatim });
    };
    while (index < source.length) {
      const char = source[index]!;
      const next = source[index + 1];
      if (/\s/u.test(char)) {
        index += 1;
        continue;
      }
      if (char === '/' && next === '/') {
        index = this.lineEnd(index);
        continue;
      }
      if (char === '/' && next === '*') {
        const end = source.indexOf('*/', index + 2);
        index = end < 0 ? source.length : end + 2;
        continue;
      }
      if (char === '#' && this.startsLine(index)) {
        index = this.lineEnd(index);
        continue;
      }
      if (char === '\'') {
        let end = index + 1;
        while (end < source.length && source[end] !== '\'' && source[end] !== '\n') end += source[end] === '\\' ? 2 : 1;
        push('other', '', index);
        index = end + 1;
        continue;
      }
      if (char === '"' || char === '@' || char === '$') {
        const prefix = /(?:\$+@?|@\$*)?"/uy;
        prefix.lastIndex = index;
        const match = prefix.exec(source);
        if (match) {
          const dollars = match[0].split('$').length - 1;
          const quote = index + match[0].length - 1;
          const literal = !match[0].includes('@') && runLength(source, quote, '"') >= 3
            ? this.rawString(quote, dollars)
            : this.string(quote, match[0].includes('@'), dollars > 0);
          push('string', '', index, literal.value);
          index = literal.end;
          continue;
        }
      }
      const verbatim = char === '@';
      const start = verbatim ? index + 1 : index;
      if (IDENTIFIER_START.test(source[start] ?? '')) {
        let end = start + 1;
        while (end < source.length && IDENTIFIER_PART.test(source[end]!)) end += 1;
        push('identifier', source.slice(start, end), index, null, verbatim);
        index = end;
        continue;
      }
      if (char >= '0' && char <= '9') {
        let end = index + 1;
        while (end < source.length && /[0-9A-Za-z_]/u.test(source[end]!)) end += 1;
        push('other', '', index);
        index = end;
        continue;
      }
      if (hole) {
        // A `:` outside any bracket starts the format clause, which is text up to the closing brace.
        if (depth === 0 && char === ':' && next !== ':' && source[index - 1] !== ':') {
          const end = source.indexOf('}', index);
          return end < 0 ? source.length : end + 1;
        }
        if (char === '}' && depth === 0) return index + 1;
        if (char === '{' || char === '(' || char === '[') depth += 1;
        if (char === '}' || char === ')' || char === ']') depth -= 1;
      }
      push('punctuator', char, index);
      index += 1;
    }
    return source.length;
  }

  private lineEnd(index: number): number {
    const end = this.source.indexOf('\n', index);
    return end < 0 ? this.source.length : end;
  }

  private startsLine(index: number): boolean {
    let before = index - 1;
    while (before >= 0 && this.source[before] !== '\n' && /\s/u.test(this.source[before]!)) before -= 1;
    return before < 0 || this.source[before] === '\n';
  }

  /** A regular or verbatim, possibly interpolated, string whose opening quote is at `quote`. */
  private string(quote: number, verbatim: boolean, interpolated: boolean): { readonly value: string | null; readonly end: number } {
    const source = this.source;
    let text = '';
    let holes = false;
    let index = quote + 1;
    while (index < source.length) {
      const char = source[index]!;
      if (char === '"') {
        if (!verbatim || source[index + 1] !== '"') break;
        text += '"';
        index += 2;
      } else if (!verbatim && char === '\n') {
        break;
      } else if (!verbatim && char === '\\') {
        text += source.slice(index, index + 2);
        index += 2;
      } else if (interpolated && (char === '{' || char === '}') && source[index + 1] === char) {
        text += char;
        index += 2;
      } else if (interpolated && char === '{') {
        holes = true;
        index = this.lex(index + 1, true, null);
      } else {
        text += char;
        index += 1;
      }
    }
    return { value: holes ? null : verbatim ? text : decodeEscapes(text), end: index + 1 };
  }

  /** A raw string, `"""..."""` with three or more quotes, interpolated by runs of `dollars` braces. */
  private rawString(quote: number, dollars: number): { readonly value: string | null; readonly end: number } {
    const source = this.source;
    const quotes = runLength(source, quote, '"');
    let holes = false;
    let index = quote + quotes;
    while (index < source.length) {
      const char = source[index]!;
      if (char === '"') {
        const run = runLength(source, index, '"');
        if (run >= quotes) return { value: holes ? null : rawValue(source.slice(quote + quotes, index + run - quotes)), end: index + run };
        index += run;
      } else if (dollars > 0 && char === '{') {
        const run = runLength(source, index, '{');
        index += run;
        if (run >= dollars) {
          holes = true;
          index = this.lex(index, true, null) + dollars - 1;
        }
      } else {
        index += 1;
      }
    }
    return { value: null, end: source.length };
  }
}

const isPunctuator = (token: Token | undefined, text: string): boolean => token?.kind === 'punctuator' && token.text === text;

/** The index of the token that closes the bracket at `open`, counting only that bracket kind; null when none does. */
function closingIndex(tokens: readonly Token[], open: number, opening: string, closing: string): number | null {
  let depth = 0;
  for (let index = open; index < tokens.length; index += 1) {
    if (isPunctuator(tokens[index], opening)) depth += 1;
    else if (isPunctuator(tokens[index], closing)) {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return null;
}

interface Attribute {
  /** The last identifier of the attribute's name, without the `Attribute` suffix. */
  readonly name: string;
  readonly testNames: readonly string[];
  readonly displayNames: readonly string[];
}

/** The value of `literal` or `literal + literal ...` in tokens `[from, to)`, or null for any other expression. */
function literalValue(tokens: readonly Token[], from: number, to: number): string | null {
  if (from >= to || (to - from) % 2 === 0) return null;
  let value = '';
  for (let index = from; index < to; index += 1) {
    const token = tokens[index]!;
    if ((index - from) % 2 === 1) {
      if (!isPunctuator(token, '+')) return null;
    } else {
      if (token.kind !== 'string' || token.value === null) return null;
      value += token.value;
    }
  }
  return value;
}

/** The named `TestName` and `DisplayName` strings of the argument list between `open` and `close`. */
function namedStrings(tokens: readonly Token[], open: number, close: number): { readonly testNames: string[]; readonly displayNames: string[] } {
  const testNames: string[] = [];
  const displayNames: string[] = [];
  let depth = 0;
  let start = open + 1;
  for (let index = open + 1; index <= close; index += 1) {
    const token = tokens[index]!;
    if (index < close && (depth > 0 || !isPunctuator(token, ','))) {
      if (isPunctuator(token, '(') || isPunctuator(token, '[') || isPunctuator(token, '{')) depth += 1;
      else if (isPunctuator(token, ')') || isPunctuator(token, ']') || isPunctuator(token, '}')) depth -= 1;
      continue;
    }
    const name = tokens[start];
    if (name?.kind === 'identifier' && isPunctuator(tokens[start + 1], '=') && (name.text === 'TestName' || name.text === 'DisplayName')) {
      const value = literalValue(tokens, start + 2, index);
      if (value !== null) (name.text === 'TestName' ? testNames : displayNames).push(value);
    }
    start = index + 1;
  }
  return { testNames, displayNames };
}

/** The attributes of the section whose `[` is at `open` and the index of its `]`; null when it is no attribute section. */
function attributeSection(tokens: readonly Token[], open: number): { readonly attributes: readonly Attribute[]; readonly close: number } | null {
  const close = closingIndex(tokens, open, '[', ']');
  if (close === null) return null;
  let index = open + 1;
  let target: string | null = null;
  if (tokens[index]?.kind === 'identifier' && isPunctuator(tokens[index + 1], ':') && !isPunctuator(tokens[index + 2], ':')) {
    target = tokens[index]!.text;
    index += 2;
  }
  const attributes: Attribute[] = [];
  while (index < close) {
    let name: string | null = null;
    while (tokens[index]?.kind === 'identifier') {
      name = tokens[index]!.text;
      index += 1;
      if (isPunctuator(tokens[index], '<')) {
        const end = closingIndex(tokens, index, '<', '>');
        if (end === null) return null;
        index = end + 1;
      }
      if (isPunctuator(tokens[index], '.')) index += 1;
      else if (isPunctuator(tokens[index], ':') && isPunctuator(tokens[index + 1], ':')) index += 2;
      else break;
    }
    if (name === null) return null;
    let strings: { readonly testNames: string[]; readonly displayNames: string[] } = { testNames: [], displayNames: [] };
    if (isPunctuator(tokens[index], '(')) {
      const end = closingIndex(tokens, index, '(', ')');
      if (end === null || end > close) return null;
      strings = namedStrings(tokens, index, end);
      index = end + 1;
    }
    // An attribute with another target, such as `[return: ...]`, is not an attribute of the method itself.
    if (target === null || target === 'method') attributes.push({ name: name.replace(/(?<=.)Attribute$/u, ''), ...strings });
    if (isPunctuator(tokens[index], ',')) index += 1;
    else if (index !== close) return null;
  }
  return { attributes, close };
}

/** The name of the method whose declaration starts at `start`, or null when what starts there is no method. */
function methodName(tokens: readonly Token[], start: number): string | null {
  for (let index = start; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.kind === 'punctuator') {
      if (token.text === ';' || token.text === '{' || token.text === '}' || token.text === '=') return null;
      if (token.text === '(' || token.text === '[') {
        const end = closingIndex(tokens, index, token.text, token.text === '(' ? ')' : ']');
        if (end === null) return null;
        index = end;
      }
      continue;
    }
    if (token.kind !== 'identifier') continue;
    if (!token.verbatim && NOT_A_METHOD.has(token.text)) return null;
    let after = index + 1;
    if (isPunctuator(tokens[after], '<')) {
      const end = closingIndex(tokens, after, '<', '>');
      if (end !== null) after = end + 1;
    }
    if (isPunctuator(tokens[after], '(') && (token.verbatim || !MODIFIERS.has(token.text))) return token.text;
  }
  return null;
}

/** Every test method in `source`, in source order. */
export function findCSharpTestDeclarations(source: string): CSharpTestDeclaration[] {
  const tokens: Token[] = [];
  new Lexer(source).lex(0, false, tokens);

  const declarations: CSharpTestDeclaration[] = [];
  let line = 1;
  let counted = 0;
  for (let index = 0; index < tokens.length; index += 1) {
    if (!isPunctuator(tokens[index], '[')) continue;
    // Attributes of a member follow the start of the file or the end of what stands before the member; a `[` after
    // anything else is an indexer, an array type or a parameter attribute.
    const before = tokens[index - 1];
    if (before !== undefined && !(isPunctuator(before, '{') || isPunctuator(before, '}') || isPunctuator(before, ';'))) continue;

    const attributes: Attribute[] = [];
    let cursor = index;
    while (isPunctuator(tokens[cursor], '[')) {
      const section = attributeSection(tokens, cursor);
      if (section === null) break;
      attributes.push(...section.attributes);
      cursor = section.close + 1;
    }
    if (!attributes.some((attribute) => TEST_ATTRIBUTES.has(attribute.name))) continue;
    const name = methodName(tokens, cursor);
    if (name === null) continue;

    for (; counted < tokens[index]!.offset; counted += 1) if (source[counted] === '\n') line += 1;
    declarations.push({
      name,
      testNames: attributes.flatMap((attribute) => attribute.testNames),
      displayNames: attributes.flatMap((attribute) => attribute.displayNames),
      line,
    });
  }
  return declarations;
}
