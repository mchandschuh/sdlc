/**
 * Harness of the conformance test of the agent guard's command splitter (WI-0320).
 *
 * The shell is the oracle. A command line runs in a `bash` in which `git` and `sdlc` are functions that only
 * append their arguments to a record file; the Git and sdlc calls bash made are compared with the calls the
 * guard's `toolCalls` finds in the same line. The harness runs only harmless words: `harmlessViolation` reads
 * the line with a scanner of its own (never the guard's splitter, whose defects it must not share) and refuses
 * every command word other than `git`, `sdlc`, `echo`, `true`, `printf` and a `cat` of a heredoc before bash
 * starts. The line runs in a newly created temporary directory with an empty PATH.
 *
 * Nothing here changes the guard: the corpus lists lines, and the known-gap register lists the lines on which
 * the splitter and the shell differ today, each under the work item that is fixing it.
 */
import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';

/** The calls of a command line, one string for each distinct call: `git <subcommand>` or `sdlc <words>`. */
export type Splitter = (line: string) => string[];

/** A line on which the splitter and the shell differ, entered under the work item (or `draft:<key>`) that covers it. */
export interface KnownGap {
  readonly line: string;
  readonly id: string;
  readonly note: string;
}

export interface Comparison {
  readonly line: string;
  readonly bash: string[];
  readonly guard: string[];
  readonly agrees: boolean;
}

export interface CorpusResult {
  readonly agreeing: string[];
  readonly knownGaps: Array<Comparison & { readonly id: string }>;
  readonly failures: string[];
}

export interface OracleOptions {
  /** The PATH of the inner bash. Empty directory by default; a test passes another to prove the refusal comes first. */
  readonly searchPath?: string;
}

export interface OracleRun {
  readonly calls: string[];
  /** The arguments of every call bash made, tool first, in the order it made them. */
  readonly records: string[][];
  /** The directory the line ran in; it is removed before the function returns. */
  readonly workingDirectory: string;
}

const HARMLESS = new Set(['git', 'sdlc', 'echo', 'true', 'printf']);
const RESERVED = new Set(['!', '{', '}']);
/** Variables the recording functions and bash itself depend on; a line that assigns one is refused. */
const PROTECTED_VARIABLES = new Set(['ORACLE_RECORD', 'PATH', 'HOME', 'IFS', 'BASH_ENV', 'ENV', 'SHELLOPTS', 'BASHOPTS', 'PROMPT_COMMAND', 'PS4']);

interface Command {
  head?: string;
  cat: boolean;
  heredoc: boolean;
  args: number;
  firstArgument?: WordText;
  assigned: string[];
}

interface WordText {
  /** The word with its quotes removed and each expansion kept as its source text. */
  readonly text: string;
  readonly raw: string;
  /** True when the word holds no expansion and no quoting that could hide a word. */
  readonly literal: boolean;
  readonly quoted: boolean;
}

/**
 * A conservative scanner of a command line for command words. It follows quotes, `$(...)`, backquotes, comments,
 * line continuations, redirections and heredocs, and reports every command word that is not harmless. When it is
 * unsure it refuses: a false refusal costs a corpus line, a false acceptance could run a word.
 */
class WordScanner {
  private text: string;
  private position = 0;
  readonly violations: string[] = [];
  private readonly pending: Array<{ delimiter: string; quoted: boolean; strip: boolean }> = [];
  private readonly assignments = new Map<string, Array<string | null>>();
  /** Variables assigned where bash does not keep them for later commands: before a command word, or in a nested list. */
  private readonly transientAssignments = new Set<string>();
  private readonly variableHeads = new Map<string, number>();
  private readonly source: string;
  private readonly closers: Array<')' | '`' | null> = [];

  constructor(text: string) {
    this.text = text;
    this.source = text;
  }

  scan(): string[] {
    this.list(null);
    for (const [name, uses] of this.variableHeads) {
      const values = this.assignments.get(name) ?? [];
      if (values.length === 0 || values.some((value) => value === null || !HARMLESS.has(value))) {
        this.violations.push(`command word "$${name}" (a variable that is not assigned a harmless word)`);
      }
      if (this.transientAssignments.has(name)) this.violations.push(`command word "$${name}" (the variable is assigned where bash does not keep it)`);
      // The name may appear only in its assignments and as the command word: `printf -v`, `read` or a computed
      // name could change the variable in a way the scan does not follow.
      const occurrences = this.source.match(new RegExp(`(?<![A-Za-z0-9_])${name}(?![A-Za-z0-9_])`, 'gu'))?.length ?? 0;
      if (occurrences !== values.length + uses) this.violations.push(`command word "$${name}" (the variable is used elsewhere in the line)`);
    }
    return this.violations;
  }

  private get character(): string | undefined {
    return this.text[this.position];
  }

  private finish(command: Command): void {
    if (command.cat && (!command.heredoc || command.args > 0)) this.violations.push('command word "cat" (allowed only for a heredoc)');
    if (command.head !== undefined) for (const name of command.assigned) this.transientAssignments.add(name);
    const first = command.firstArgument;
    if (command.head === 'printf' && first !== undefined && (first.raw.startsWith('-') || /[$`]/u.test(first.raw))) {
      this.violations.push('command word "printf" (with an option or an expansion as its first argument, which could assign a variable)');
    }
  }

  /** Reads commands up to the `close` character that ends a `$(...)`, a parenthesis or a backquote, or to the end of the text. */
  private list(close: ')' | '`' | null): void {
    this.closers.push(close);
    try {
      this.readList(close);
    } finally {
      this.closers.pop();
    }
  }

  private readList(close: ')' | '`' | null): void {
    let command: Command = { cat: false, heredoc: false, args: 0, assigned: [] };
    // The separator before the command; an assignment is kept for later commands only when the lines around it are plain.
    let before = '';
    const end = (separator: string): void => {
      const plain = (text: string): boolean => text === '' || text === ';' || text === '\n';
      if (command.head === undefined && !(plain(before) && plain(separator))) for (const name of command.assigned) this.transientAssignments.add(name);
      this.finish(command);
      command = { cat: false, heredoc: false, args: 0, assigned: [] };
      before = separator;
    };
    while (this.position < this.text.length) {
      const character = this.text[this.position];
      if (close !== null && character === close) {
        this.position += 1;
        end('');
        return;
      }
      if (character === '\n') {
        this.position += 1;
        end('\n');
        this.readHeredocBodies();
      } else if (character === ' ' || character === '\t') {
        this.position += 1;
      } else if (character === '\\' && this.text[this.position + 1] === '\n') {
        this.position += 2;
      } else if (character === '#') {
        while (this.position < this.text.length && this.text[this.position] !== '\n') this.position += 1;
      } else if (character === ';' || character === '|' || (character === '&' && this.text[this.position + 1] !== '>')) {
        const separatorStart = this.position;
        this.position += 1;
        while (this.character === ';' || this.character === '|' || this.character === '&') this.position += 1;
        end(this.text.slice(separatorStart, this.position));
      } else if (character === '(') {
        if (command.head !== undefined) this.violations.push('a function definition or an unexpected parenthesis');
        this.position += 1;
        this.list(')');
      } else if (character === ')') {
        this.violations.push('an unbalanced parenthesis');
        this.position += 1;
      } else if (character === '<' || character === '>' || character === '&') {
        this.redirection(command);
      } else {
        const word = this.word();
        if (/^\d+$/u.test(word.raw) && (this.character === '<' || this.character === '>')) continue;
        this.classify(command, word);
      }
    }
    end('');
  }

  private classify(command: Command, word: WordText): void {
    if (command.head !== undefined) {
      if (command.args === 0) command.firstArgument = word;
      command.args += 1;
      return;
    }
    const assignment = /^([A-Za-z_][A-Za-z0-9_]*)=/u.exec(word.raw);
    if (assignment !== null) {
      command.assigned.push(assignment[1]);
      if (this.closers.length > 1) this.transientAssignments.add(assignment[1]);
      if (PROTECTED_VARIABLES.has(assignment[1])) this.violations.push(`an assignment to ${assignment[1]}`);
      const value = word.literal ? word.raw.slice(assignment[0].length) : null;
      this.assignments.set(assignment[1], [...(this.assignments.get(assignment[1]) ?? []), value]);
      return;
    }
    if (RESERVED.has(word.raw)) return;
    command.head = word.raw;
    const variable = /^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))$/u.exec(word.raw);
    if (word.literal && word.raw === 'cat') command.cat = true;
    else if (word.literal && HARMLESS.has(word.raw)) return;
    else if (variable !== null && !word.quoted) {
      const name = variable[1] ?? variable[2];
      this.variableHeads.set(name, (this.variableHeads.get(name) ?? 0) + 1);
    }
    else this.violations.push(`command word "${word.raw}"`);
  }

  private redirection(command: Command): void {
    const rest = this.text.slice(this.position);
    const operator = /^(?:<<<|<<-|<<|<&|<>|<\(|>\(|&>>|&>|>>|>&|>\||<|>)/u.exec(rest)?.[0];
    if (operator === undefined) {
      this.violations.push(`an unreadable operator at "${rest.slice(0, 8)}"`);
      this.position += 1;
      return;
    }
    this.position += operator.length;
    if (operator === '<(' || operator === '>(') {
      this.violations.push('a process substitution');
      return;
    }
    while (this.character === ' ' || this.character === '\t') this.position += 1;
    const target = this.word();
    if (operator === '<<' || operator === '<<-') {
      command.heredoc = true;
      this.pending.push({ delimiter: target.text, quoted: target.quoted, strip: operator === '<<-' });
    } else if (operator === '<<<') {
      // A here-string is data: only its expansions matter, and word() scanned them.
    } else if (operator === '<&' || operator === '>&') {
      if (!/^(?:\d+|-)$/u.test(target.raw)) this.violations.push(`a redirection target "${target.raw}"`);
    } else if (!target.literal || !safeTarget(target.raw)) {
      this.violations.push(`a redirection target "${target.raw}"`);
    }
  }

  private readHeredocBodies(): void {
    for (const heredoc of this.pending.splice(0)) {
      const start = this.position;
      let body = '';
      while (this.position < this.text.length) {
        let lineEnd = this.text.indexOf('\n', this.position);
        if (lineEnd === -1) lineEnd = this.text.length;
        const line = this.text.slice(this.position, lineEnd);
        this.position = Math.min(lineEnd + 1, this.text.length);
        if ((heredoc.strip ? line.replace(/^\t+/u, '') : line) === heredoc.delimiter) break;
        body += `${line}\n`;
      }
      if (!heredoc.quoted && this.position >= start) this.expansionsOf(body);
    }
  }

  /** Scans the body of a heredoc with an unquoted delimiter: only its expansions run. */
  private expansionsOf(body: string): void {
    const saved = { text: this.text, position: this.position };
    this.text = body;
    this.position = 0;
    while (this.position < this.text.length) {
      const character = this.text[this.position];
      if (character === '\\') this.position += 2;
      else if (character === '$' && this.text[this.position + 1] === '(') {
        this.position += 2;
        this.list(')');
      } else if (character === '`') {
        this.position += 1;
        this.list('`');
      } else this.position += 1;
    }
    this.text = saved.text;
    this.position = saved.position;
  }

  /** Reads one word, running the scanner over the substitutions inside it. */
  private word(): WordText {
    let text = '';
    let raw = '';
    let literal = true;
    let quoted = false;
    while (this.position < this.text.length) {
      const character = this.text[this.position];
      if (character === ' ' || character === '\t' || character === '\n' || ';&|()<>'.includes(character)) break;
      if (character === '`' && this.closers[this.closers.length - 1] === '`') break;
      const start = this.position;
      if (character === '\\') {
        if (this.text[this.position + 1] === '\n') {
          this.position += 2;
          continue;
        }
        text += this.text[this.position + 1] ?? '';
        this.position += 2;
        literal = false;
        quoted = true;
      } else if (character === '\'') {
        const end = this.text.indexOf('\'', this.position + 1);
        const stop = end === -1 ? this.text.length : end;
        text += this.text.slice(this.position + 1, stop);
        this.position = stop + 1;
        literal = false;
        quoted = true;
      } else if (character === '$' && this.text[this.position + 1] === '\'') {
        let index = this.position + 2;
        while (index < this.text.length && this.text[index] !== '\'') index += this.text[index] === '\\' ? 2 : 1;
        text += this.text.slice(this.position + 2, index);
        this.position = index + 1;
        literal = false;
        quoted = true;
      } else if (character === '"') {
        this.position += 1;
        quoted = true;
        literal = false;
        while (this.position < this.text.length && this.text[this.position] !== '"') {
          const inner = this.text[this.position];
          if (inner === '\\') {
            text += this.text[this.position + 1] ?? '';
            this.position += 2;
          } else if (inner === '$' && this.text[this.position + 1] === '(') {
            this.position += 2;
            this.list(')');
            text += '$()';
          } else if (inner === '`') {
            this.position += 1;
            this.list('`');
            text += '``';
          } else {
            text += inner;
            this.position += 1;
          }
        }
        this.position += 1;
      } else if (character === '$' && this.text[this.position + 1] === '(') {
        this.position += 2;
        this.list(')');
        text += '$()';
        literal = false;
      } else if (character === '`') {
        this.position += 1;
        this.list('`');
        text += '``';
        literal = false;
      } else {
        if (character === '$' || character === '*' || character === '?' || character === '[' || character === '~' || character === '{') literal = false;
        text += character;
        this.position += 1;
      }
      raw += this.text.slice(start, this.position);
    }
    if (text.length === 0 && raw.length === 0) this.position += 1;
    return { text, raw, literal, quoted };
  }
}

/** True for a redirection target the harness lets bash open: `/dev/null`, or a plain relative path inside the working directory. */
function safeTarget(target: string): boolean {
  if (target === '/dev/null') return true;
  return target.length > 0 && !target.startsWith('/') && !target.startsWith('-') && !target.split('/').includes('..');
}

/**
 * The first reason `line` may not run in the oracle, or undefined when every command word is harmless. The
 * reason names the word: `command word "touch"`.
 */
export function harmlessViolation(line: string): string | undefined {
  return new WordScanner(line).scan()[0];
}

/** The path of the `bash` that the system PATH finds. */
function findBash(): string {
  for (const directory of (process.env.PATH ?? '').split(delimiter)) {
    const candidate = join(directory, 'bash');
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // next directory
    }
  }
  throw new Error('conformance harness: no bash on PATH');
}

const PRELUDE = [
  // `set -u` makes a variable that was never set an error instead of an empty word, `readonly` keeps a line from redirecting the record.
  'readonly ORACLE_RECORD PATH; set -u',
  'git() { printf "%s\\0" git "$@" >> "$ORACLE_RECORD"; printf "\\001" >> "$ORACLE_RECORD"; printf "."; }',
  'sdlc() { printf "%s\\0" sdlc "$@" >> "$ORACLE_RECORD"; printf "\\001" >> "$ORACLE_RECORD"; printf "."; }',
  'cat() { local text; while IFS= read -r text || [ -n "$text" ]; do printf "%s\\n" "$text"; done; }',
  '',
].join('\n');

const GIT_OPTIONS_WITH_VALUE = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env', '--exec-path']);

/** The call of one recorded argument vector: `git <subcommand>` (the first argument that is not a global option or its value), or `sdlc <words>`. */
function callOf(argv: string[]): string {
  const [tool, ...words] = argv;
  if (tool === 'sdlc') return ['sdlc', ...words].join(' ');
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index];
    if (GIT_OPTIONS_WITH_VALUE.has(word)) index += 1;
    else if (!word.startsWith('-')) return `git ${word}`;
  }
  return 'git';
}

/**
 * Runs `line` in a bash whose `git` and `sdlc` record their calls, in a newly created temporary directory that is
 * removed afterwards, and returns the distinct calls bash made. A line with a command word outside the harmless
 * list throws before bash starts; a line bash cannot parse or that makes bash fail throws as a harness error.
 */
export function oracleRun(line: string, options: OracleOptions = {}): OracleRun {
  const violation = harmlessViolation(line);
  if (violation !== undefined) throw new Error(`conformance harness refuses to run the line ${JSON.stringify(line)}: ${violation}`);
  const root = mkdtempSync(join(tmpdir(), 'sdlc-guard-oracle-'));
  const workingDirectory = join(root, 'work');
  const emptyPath = join(root, 'empty');
  const record = join(root, 'record');
  try {
    mkdirSync(workingDirectory);
    mkdirSync(emptyPath);
    const result = spawnSync(findBash(), ['--noprofile', '--norc', '-c', `${PRELUDE}${line}`], {
      cwd: workingDirectory,
      env: { PATH: options.searchPath ?? emptyPath, HOME: root, ORACLE_RECORD: record, LC_ALL: 'C' },
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
      timeout: 10_000,
    });
    if (result.error !== undefined || result.status === null || /syntax error|unexpected EOF|command not found|readonly variable|unbound variable/u.test(result.stderr)) {
      throw new Error(`conformance harness: bash did not run the line ${JSON.stringify(line)}: ${result.error?.message ?? result.stderr}`);
    }
    const recorded = existsSync(record) ? readFileSync(record, 'utf8') : '';
    const records = recorded.split('\u0001').filter((entry) => entry.length > 0).map((entry) => entry.split('\0').slice(0, -1));
    return { calls: [...new Set(records.map(callOf))].sort(), records, workingDirectory };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** The calls of the guard's `toolCalls` as the strings the comparison uses: its `git` and `sdlc` calls, `state` calls ignored. */
export function guardSplitter(toolCalls: (command: string, cwd: string) => Array<{ tool: string; subcommand?: string; words?: string[] }>): Splitter {
  return (line) => {
    const found = toolCalls(line, resolve('/')).flatMap((call) => {
      if (call.tool === 'git') return [call.subcommand === undefined ? 'git' : `git ${call.subcommand}`];
      if (call.tool === 'sdlc') return [['sdlc', ...(call.words ?? []).slice(1)].join(' ')];
      return [];
    });
    return [...new Set(found)].sort();
  };
}

/** Compares the calls bash made with the calls the splitter found, as sets. */
export function compareLine(line: string, splitter: Splitter, options: OracleOptions = {}): Comparison {
  const bash = oracleRun(line, options).calls;
  const guard = [...new Set(splitter(line))].sort();
  return { line, bash, guard, agrees: bash.length === guard.length && bash.every((call, index) => call === guard[index]) };
}

function listOf(calls: readonly string[]): string {
  return calls.length === 0 ? 'none' : calls.map((call) => `\`${call}\``).join(', ');
}

/** The message of a difference: the line, the calls bash made and the calls the guard found. */
export function describeDifference(comparison: Comparison): string {
  return `the splitter differs from bash on ${JSON.stringify(comparison.line)}: bash made ${listOf(comparison.bash)}; the guard found ${listOf(comparison.guard)}`;
}

/**
 * Runs every line of the corpus through the oracle and the splitter. A difference on a line that is not entered in
 * the register, an entry whose line now agrees, and an entry whose line is not in the corpus are failures.
 */
export function checkCorpus(lines: readonly string[], splitter: Splitter, register: readonly KnownGap[], options: OracleOptions = {}): CorpusResult {
  const agreeing: string[] = [];
  const knownGaps: CorpusResult['knownGaps'] = [];
  const failures: string[] = [];
  for (const line of lines) {
    const comparison = compareLine(line, splitter, options);
    const entry = register.find((gap) => gap.line === line);
    if (comparison.agrees) {
      if (entry === undefined) agreeing.push(line);
      else failures.push(`the known gap ${entry.id} on ${JSON.stringify(line)} now agrees with bash; remove its entry from the register`);
    } else if (entry === undefined) failures.push(describeDifference(comparison));
    else knownGaps.push({ ...comparison, id: entry.id });
  }
  for (const entry of register) {
    if (!lines.includes(entry.line)) failures.push(`the known gap ${entry.id} names a line that is not in the corpus: ${JSON.stringify(entry.line)}`);
  }
  return { agreeing, knownGaps, failures };
}

/** A command line quoted in the request of a work item, written as a literal (a word outside the harmless list is replaced by a listed one). */
export interface QuotedLine {
  readonly workItem: string;
  readonly line: string;
}

/** The lines quoted in the requests of the work items whose defects the splitter had, each work item at least once. */
export const QUOTED_LINES: readonly QuotedLine[] = [
  // WI-0102: heredoc text written to a file, handed to a program as data, or read as a commit message.
  { workItem: 'WI-0102', line: 'cat > file <<EOF\nthe text mentions git worktree and git commit\nEOF' },
  { workItem: 'WI-0102', line: 'cat > file <<EOF\nthe text mentions git push and git status\nEOF' },
  { workItem: 'WI-0102', line: 'git commit -F - <<EOF\nthe integrator runs git rebase\nEOF' },
  // WI-0196: an unquoted command substitution as the value of a Git option.
  { workItem: 'WI-0196', line: 'git -C $(git rev-parse --show-toplevel) config --unset remote.origin.url' },
  { workItem: 'WI-0196', line: 'git -C $(echo .) push origin master' },
  { workItem: 'WI-0196', line: 'git -C `echo .` push origin master' },
  // WI-0198: an unquoted parameter expansion in braces.
  { workItem: 'WI-0198', line: 'git -C ${HOME}/x push origin master' },
  { workItem: 'WI-0198', line: 'git -C ${HOME}/x push' },
  // WI-0199: a quoted value that starts with a redirection character, and redirected reads.
  { workItem: 'WI-0199', line: 'git config user.email "<me@example.invalid>"' },
  { workItem: 'WI-0199', line: 'git config user.name ">x"' },
  { workItem: 'WI-0199', line: 'git config user.name 2>/dev/null' },
  { workItem: 'WI-0199', line: 'git config user.name > out.txt' },
  // WI-0245: backquotes in single quotes are data, in double quotes and unquoted they run.
  { workItem: 'WI-0245', line: 'echo \'a `git push` b\'' },
  { workItem: 'WI-0245', line: 'echo \'s/x `git push` y/z/\' f.txt' },
  { workItem: 'WI-0245', line: 'echo "a `git push` b"' },
  { workItem: 'WI-0245', line: 'echo a `git push` b' },
  // WI-0249: `$(...)` in single quotes is data, in double quotes and unquoted it runs.
  { workItem: 'WI-0249', line: 'echo \'$(git push)\'' },
  { workItem: 'WI-0249', line: 'echo "$(git push)"' },
  { workItem: 'WI-0249', line: 'echo $(git push)' },
  // WI-0253: git reset of a path.
  { workItem: 'WI-0253', line: 'git reset README.md' },
  { workItem: 'WI-0253', line: 'git reset -- README.md' },
  // WI-0271: a quote in a comment or in a heredoc that is not data, before a push after the heredoc.
  { workItem: 'WI-0271', line: '# don\'t\ncat > x.txt <<\'EOF\'\nit\'s\nEOF\ngit push origin master' },
  { workItem: 'WI-0271', line: 'git commit -F - <<\'EOF\' # the reviewer\'s message\nthe message\nEOF\ngit push origin master' },
  { workItem: 'WI-0271', line: 'cat <<\'A\'\ndon\'t\nA\ncat > x.txt <<\'B\'\nit\'s\nB\ngit push origin master' },
];

export const CONSTRUCTS = [
  'single quotes', 'double quotes', '$(...)', '${...}', 'backquotes', 'quoted heredoc', 'unquoted heredoc', 'comment',
  'line continuation', ';', '&&', '||', 'pipe', 'subshell', 'redirection',
] as const;
export type Construct = (typeof CONSTRUCTS)[number];
export const POSITIONS = ['before', 'option value', 'after'] as const;
export type Position = (typeof POSITIONS)[number];

export interface GeneratedLine {
  readonly construct: Construct;
  readonly position: Position;
  readonly line: string;
  /** The text of the construct in the line. */
  readonly needle: string;
}

/**
 * For each construct, its lines before the blocked call `git push origin master`, inside an option value of it (between
 * `git` and `push`) and after it. Every line runs the push, and every Git call in it: a line whose Git calls bash would
 * not all make is not generated.
 */
const GRID: Record<Construct, { needle: string; before: string[]; option: string[]; after: string[] }> = {
  'single quotes': {
    needle: '\'',
    before: ['echo \'a b\'; git push origin master'],
    option: ['git -c \'x.y=a b\' push origin master', 'git -c \'x.y=$(git fetch)\' push origin master'],
    after: ['git push origin master; echo \'a;b\''],
  },
  'double quotes': {
    needle: '"',
    before: ['echo "a b"; git push origin master'],
    option: ['git -c "x.y=a b" push origin master', 'git -c "x.y=$(echo a)" push origin master'],
    after: ['git push origin master; echo "a b"'],
  },
  '$(...)': {
    needle: '$(',
    before: ['echo $(echo a); git push origin master'],
    option: ['git -C $(echo .) push origin master', 'git -c x.y=$(git fetch) push origin master'],
    after: ['git push origin master $(echo a)', 'git push origin master $(git fetch)'],
  },
  '${...}': {
    needle: '${',
    before: ['echo ${HOME}; git push origin master'],
    option: ['git -C ${HOME}/x push origin master', 'git -c x.y=${HOME:-a} push origin master'],
    after: ['git push origin master ${HOME}'],
  },
  backquotes: {
    needle: '`',
    before: ['echo `echo a`; git push origin master'],
    option: ['git -C `echo .` push origin master'],
    after: ['git push origin master `echo a`'],
  },
  'quoted heredoc': {
    needle: '<<\'',
    before: ['cat <<\'EOF\'\n$(git fetch)\nEOF\ngit push origin master'],
    option: ['git -c x.y=$(cat <<\'EOF\'\nabc\nEOF\n) push origin master'],
    after: ['git push origin master; cat <<\'EOF\'\n$(git fetch)\nEOF'],
  },
  'unquoted heredoc': {
    needle: '<<',
    before: ['cat <<EOF\n$(echo a)\nEOF\ngit push origin master'],
    option: ['git -c x.y=$(cat <<EOF\nabc\nEOF\n) push origin master'],
    after: ['git push origin master; cat <<EOF\ngit fetch\nEOF'],
  },
  comment: {
    needle: '#',
    before: ['# git fetch\ngit push origin master', 'true # git fetch\ngit push origin master'],
    option: ['git -c "x.y=a # git fetch" push origin master', 'git -c x.y=$(echo a # git fetch\n) push origin master'],
    after: ['git push origin master # git fetch'],
  },
  'line continuation': {
    needle: '\\\n',
    before: ['echo a \\\nb; git push origin master'],
    option: ['git \\\n-c x.y=1 push origin master', 'git -c x.y=a\\\nb push origin master'],
    after: ['git push origin master \\\n--force'],
  },
  ';': {
    needle: ';',
    before: ['echo a; git push origin master'],
    option: ['git -c \'x.y=a;b\' push origin master', 'git -c x.y=a\\;b push origin master'],
    after: ['git push origin master; echo a'],
  },
  '&&': {
    needle: '&&',
    before: ['true && git push origin master'],
    option: ['git -c \'x.y=a && git fetch\' push origin master', 'git -c x.y=$(true && echo a) push origin master'],
    after: ['git push origin master && echo a'],
  },
  '||': {
    needle: '||',
    before: ['! true || git push origin master'],
    option: ['git -c \'x.y=a || git fetch\' push origin master', 'git -c x.y=$(! true || echo a) push origin master'],
    after: ['git push origin master || true'],
  },
  pipe: {
    needle: '|',
    before: ['echo a | git push origin master'],
    option: ['git -c \'x.y=a | b\' push origin master', 'git -c x.y=$(echo a | true) push origin master'],
    after: ['git push origin master | true'],
  },
  subshell: {
    needle: '(',
    before: ['(echo a); git push origin master'],
    option: ['git -c \'x.y=(a)\' push origin master', 'git -c x.y=$( (echo a) ) push origin master'],
    after: ['git push origin master; (echo a)'],
  },
  redirection: {
    needle: '>',
    before: ['echo a > out.txt; git push origin master'],
    option: ['git -c \'x.y=>a\' push origin master', 'git 2>/dev/null push origin master'],
    after: ['git push origin master > out.txt', 'git push origin master 2>&1'],
  },
};

/** The generated lines: each construct in each position around `git push origin master`. */
export function generatedLines(): GeneratedLine[] {
  return CONSTRUCTS.flatMap((construct) => {
    const { needle, before, option, after } = GRID[construct];
    return [
      ...before.map((line) => ({ construct, position: 'before' as const, line, needle })),
      ...option.map((line) => ({ construct, position: 'option value' as const, line, needle })),
      ...after.map((line) => ({ construct, position: 'after' as const, line, needle })),
    ];
  });
}

/** Lines the planner's prototype of WI-0320 found the guard reads differently from the shell, and lines with an sdlc call. */
export const EXTRA_LINES: readonly string[] = [
  'true # git push',
  'cat <<\'EOF\'\n$(git push)\nEOF',
  'g=git; $g push origin master',
  'git fetch; sdlc work-item list',
  'echo hello; sdlc work-item list --json | true',
];

/** Every line of the corpus. */
export function corpusLines(): string[] {
  return [...new Set([...QUOTED_LINES.map((quoted) => quoted.line), ...generatedLines().map((generated) => generated.line), ...EXTRA_LINES])];
}

/** The differences that remain, each under the work item that is fixing it, or under `draft:<key>` of the request draft written for it. */
export const KNOWN_GAPS: readonly KnownGap[] = [
  // WI-0102 (active): the body of a heredoc that is data is read as commands.
  { line: 'cat > file <<EOF\nthe text mentions git worktree and git commit\nEOF', id: 'WI-0102', note: 'heredoc text written to a file is read as a command' },
  { line: 'cat > file <<EOF\nthe text mentions git push and git status\nEOF', id: 'WI-0102', note: 'heredoc text written to a file is read as a push' },
  { line: 'git commit -F - <<EOF\nthe integrator runs git rebase\nEOF', id: 'WI-0102', note: 'a commit message read from standard input is read as a command' },
  { line: 'cat <<\'EOF\'\n$(git fetch)\nEOF\ngit push origin master', id: 'WI-0102', note: 'the body of a quoted heredoc is data' },
  { line: 'git push origin master; cat <<\'EOF\'\n$(git fetch)\nEOF', id: 'WI-0102', note: 'the body of a quoted heredoc of a cat after a call is data' },
  { line: 'git push origin master; cat <<EOF\ngit fetch\nEOF', id: 'WI-0102', note: 'the body of an unquoted heredoc of a cat after a call, without an expansion, is data' },
  { line: 'cat <<\'EOF\'\n$(git push)\nEOF', id: 'WI-0102', note: 'a quoted heredoc that holds a substitution is data' },
  // The request drafts of WI-0320: differences that no listed work item covers.
  { line: '# git fetch\ngit push origin master', id: 'draft:WI-0320-implementer-guard-comment-text-read-as-command', note: 'the text of a comment is read as a command (the union of the two splits keeps it)' },
  { line: 'true # git fetch\ngit push origin master', id: 'draft:WI-0320-implementer-guard-comment-text-read-as-command', note: 'the text of a comment after a command is read as a command' },
  { line: 'git -c x.y=$(echo a # git fetch\n) push origin master', id: 'draft:WI-0320-implementer-guard-comment-text-read-as-command', note: 'the text of a comment inside a substitution is read as a command' },
  { line: 'true # git push', id: 'draft:WI-0320-implementer-guard-comment-text-read-as-command', note: 'the text of a comment is read as a push, which the guard blocks' },
  { line: 'git \\\n-c x.y=1 push origin master', id: 'draft:WI-0320-implementer-guard-line-continuation-in-git-call', note: 'a line continuation inside a Git call joins a newline to the next word, so the subcommand is missed' },
  { line: 'git 2>/dev/null push origin master', id: 'draft:WI-0320-implementer-guard-redirection-before-subcommand', note: 'a redirection before the subcommand is read as the subcommand' },
  { line: 'g=git; $g push origin master', id: 'draft:WI-0320-implementer-guard-variable-as-command', note: 'a variable used as the command word is not followed' },
];
