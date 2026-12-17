/**
 * Tests of WI-0303: the agent guard's tokenizer reads a `#` that starts a word outside quotes as a comment that
 * ends at the end of its line, so a quote or a trailing backslash in a comment no longer hides the guarded
 * commands on the lines after it, and a `#` inside a word, inside quotes or inside a heredoc body hides nothing.
 * Each test decides command texts with the guard's exported `decide` (through runGuard) for every role in
 * ROLES, in a repository built by fixtureRepository; no shell runs the commands.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { cleanupTemporaryDirectories, fixtureRepository, guardPath, runGuard } from '../support/agent-definitions.js';

afterEach(cleanupTemporaryDirectories);

const PUSH = 'git push origin master';
const MERGE_AS_IS = 'node .claude/scripts/sdlc-orchestrator-state.mjs merge-as-is --work-item WI-0001';
const PUSH_REASON = 'pushing is never allowed';
const MERGE_AS_IS_REASON = 'only the dispatcher runs merge-as-is';

interface Row {
  readonly lines: readonly string[];
  /** The same command line with the comment text, from its `#` to the end of its line, removed. */
  readonly withoutComment?: readonly string[];
  /** The text the reason must contain for every role (but the dispatcher, when `exceptDispatcher`). */
  readonly reason: string;
  readonly exceptDispatcher?: boolean;
}

/** Every role's decision on each row (and on its comment-less form), compared with the expected ones. */
async function decide(rows: readonly Row[]): Promise<{ readonly observed: string[]; readonly expected: string[] }> {
  const guardModulePath = guardPath;
  const { ROLES } = await import(guardModulePath) as { ROLES: readonly string[] };
  const { main } = await fixtureRepository();
  const observed: string[] = [];
  const expected: string[] = [];
  for (const role of ROLES) {
    for (const row of rows) {
      const command = row.lines.join('\n');
      const result = await runGuard(role, { tool_name: 'Bash', tool_input: { command }, cwd: main });
      const label = `${role}: ${JSON.stringify(command)}`;
      if (row.exceptDispatcher === true && role === 'dispatcher') {
        observed.push(`${label}: ${result.status === 0 || !result.stderr.includes(MERGE_AS_IS_REASON)}`);
        expected.push(`${label}: true`);
      } else {
        observed.push(`${label}: ${result.status} ${result.stderr.includes(row.reason)}`);
        expected.push(`${label}: 2 true`);
      }
      if (row.withoutComment !== undefined) {
        const plain = await runGuard(role, { tool_name: 'Bash', tool_input: { command: row.withoutComment.join('\n') }, cwd: main });
        observed.push(`${label}: same as without the comment: ${plain.status === result.status && plain.stderr === result.stderr}`);
        expected.push(`${label}: same as without the comment: true`);
      }
    }
  }
  return { observed, expected };
}

const push = (...lines: string[]): Row => ({ lines, reason: PUSH_REASON });

describe('WI-0303 the agent guard ends a shell comment at the end of its line', () => {
  // SDLC-TEST-CASE: WI-0303-10000000_TC-COMMENT-QUOTE-LINES
  it('WI-0303-10000000_TC-COMMENT-QUOTE-LINES decides a push after a comment holding a quote or ending in a backslash as without the comment, for every role', async () => {
    const { observed, expected } = await decide([
      { ...push('# don\'t push yet', PUSH), withoutComment: ['', PUSH] },
      { ...push('# say "hi', PUSH), withoutComment: ['', PUSH] },
      { ...push('# note \\', PUSH), withoutComment: ['', PUSH] },
      { ...push('echo hi # it\'s', PUSH), withoutComment: ['echo hi ', PUSH] },
    ]);
    expect(observed).toEqual(expected);
  });

  // SDLC-TEST-CASE: WI-0303-10000000_TC-COMMENT-STATE-COMMAND
  it('WI-0303-10000000_TC-COMMENT-STATE-COMMAND decides a merge-as-is call after a comment holding a quote as without the comment, for every role', async () => {
    const { observed, expected } = await decide([
      { lines: ['# don\'t', MERGE_AS_IS], withoutComment: ['', MERGE_AS_IS], reason: MERGE_AS_IS_REASON, exceptDispatcher: true },
    ]);
    expect(observed).toEqual(expected);
  });

  // SDLC-TEST-CASE: WI-0303-10000000_TC-COMMENT-HEREDOC-LINES
  it('WI-0303-10000000_TC-COMMENT-HEREDOC-LINES decides a push after a comment on a heredoc\'s operator line or after its terminator as without the comment, for every role', async () => {
    const { observed, expected } = await decide([
      { ...push('cat > /dev/null <<\'EOF\' # it\'s', 'hello', 'EOF', PUSH), withoutComment: ['cat > /dev/null <<\'EOF\' ', 'hello', 'EOF', PUSH] },
      { ...push('cat > /dev/null <<\'EOF\'', 'hello', 'EOF', '# don\'t', PUSH), withoutComment: ['cat > /dev/null <<\'EOF\'', 'hello', 'EOF', '', PUSH] },
    ]);
    expect(observed).toEqual(expected);
  });

  // SDLC-TEST-CASE: WI-0303-10000000_TC-HASH-IN-WORD
  it('WI-0303-10000000_TC-HASH-IN-WORD blocks a push after a word that holds a #, for every role', async () => {
    const words = ['echo a#b', 'echo ${#x}', 'echo a\\ #b', 'echo ${x/ #/y}'];
    const { observed, expected } = await decide([
      ...words.map((word) => push(`${word}; ${PUSH}`)),
      ...words.map((word) => push('# don\'t', `${word}; ${PUSH}`)),
    ]);
    expect(observed).toEqual(expected);
  });

  // SDLC-TEST-CASE: WI-0303-10000000_TC-HASH-IN-QUOTES
  it('WI-0303-10000000_TC-HASH-IN-QUOTES blocks a push after a # inside quotes, for every role', async () => {
    const commands = ['echo \'a # b\'; ' + PUSH, 'echo "a # b"; ' + PUSH, 'echo $(echo \'x # y\'; ' + PUSH + ')'];
    const { observed, expected } = await decide([
      ...commands.map((command) => push(command)),
      ...commands.map((command) => push('# don\'t', command)),
    ]);
    expect(observed).toEqual(expected);
  });

  // SDLC-TEST-CASE: WI-0303-10000000_TC-HEREDOC-BODY-HASH
  it('WI-0303-10000000_TC-HEREDOC-BODY-HASH a # inside a heredoc body hides no guarded command, for every role', async () => {
    const { observed, expected } = await decide([
      push('wc -l <<\'A\'', '# it\'s', 'it\'s', 'A', PUSH),
      { lines: ['cat <<EOF', `x # $(${MERGE_AS_IS})`, 'EOF'], reason: MERGE_AS_IS_REASON, exceptDispatcher: true },
    ]);
    expect(observed).toEqual(expected);
  });

  // SDLC-TEST-CASE: WI-0303-10000000_TC-NO-HIDDEN-COMMANDS
  it('WI-0303-10000000_TC-NO-HIDDEN-COMMANDS a guarded command after a heredoc whose body quote a comment\'s quote used to pair with stays blocked, for every role', async () => {
    const { observed, expected } = await decide([
      push('# don\'t', 'wc -l <<\'A\'', 'it\'s', 'A', PUSH),
      push('# don\'t', 'cat > /dev/null <<\'EOF\'', 'it\'s', 'EOF', PUSH),
      { lines: ['cat > /dev/null <<\'EOF\' # it\'s', 'it\'s', 'EOF', MERGE_AS_IS], reason: MERGE_AS_IS_REASON, exceptDispatcher: true },
    ]);
    expect(observed).toEqual(expected);
  });
});
