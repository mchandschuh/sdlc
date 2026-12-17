/**
 * Tests of WI-0320: the conformance test of the agent guard's command splitter, with bash as the oracle. The harness
 * (tests/support/guard-splitter-conformance.ts) runs a command line in a bash whose `git` and `sdlc` only record their
 * calls and compares them with the calls the guard's exported `toolCalls` finds in the same line. The comparison cases
 * use stand-in splitters and registers; the corpus case uses the real guard module, imported into this process (no
 * guard process starts), and the real bash. Only harmless words run, in a temporary directory.
 */
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanupTemporaryDirectories, guardPath, repositoryRoot, trackTemporaryDirectory } from '../support/agent-definitions.js';
import {
  CONSTRUCTS,
  KNOWN_GAPS,
  POSITIONS,
  QUOTED_LINES,
  checkCorpus,
  compareLine,
  corpusLines,
  generatedLines,
  guardSplitter,
  harmlessViolation,
  oracleRun,
  type KnownGap,
  type Splitter,
} from '../support/guard-splitter-conformance.js';

afterEach(cleanupTemporaryDirectories);

/** The real guard's splitter: `toolCalls` of the guard module, imported into this process. */
async function realSplitter(): Promise<Splitter> {
  const guardModulePath = guardPath;
  const { toolCalls } = await import(guardModulePath) as { toolCalls: Parameters<typeof guardSplitter>[0] };
  return guardSplitter(toolCalls);
}

const findsNothing: Splitter = () => [];
const findsAPush: Splitter = () => ['git push'];

describe('WI-0320 the guard splitter agrees with bash on a corpus of command lines', () => {
  // SDLC-TEST-CASE: WI-0320-10000000_TC-ORACLE-AGREES
  it('WI-0320-10000000_TC-ORACLE-AGREES compares the calls bash made with the calls toolCalls found and reports no difference when they are equal', async () => {
    const splitter = await realSplitter();
    const rows: Array<[string, string[]]> = [
      ['git -C $(echo .) push origin master', ['git push']],
      ['git -c core.x=1 push', ['git push']],
      ['git fetch; sdlc work-item list', ['git fetch', 'sdlc work-item list']],
      ['echo \'$(git push)\'', []],
      // A Git call inside a substitution is recorded without putting its arguments into the call around it.
      ['git -C $(git rev-parse --show-toplevel) config --unset remote.origin.url', ['git config', 'git rev-parse']],
    ];
    const compared = rows.map(([line]) => compareLine(line, splitter));
    expect(compared.map((comparison) => comparison.bash)).toEqual(rows.map(([, calls]) => calls));
    expect(compared.filter((comparison) => !comparison.agrees)).toEqual([]);
    // The recording functions print only a placeholder, so the call around a substitution keeps its own arguments.
    expect(oracleRun(rows[4][0]).records).toEqual([
      ['git', 'rev-parse', '--show-toplevel'],
      ['git', '-C', '.', 'config', '--unset', 'remote.origin.url'],
    ]);
    // What a line prints is never a call: bash makes only the `git fetch`.
    expect(oracleRun('echo git push; git fetch').calls).toEqual(['git fetch']);
  });

  // SDLC-TEST-CASE: WI-0320-10000000_TC-DIFFERENCE-NAMED
  it('WI-0320-10000000_TC-DIFFERENCE-NAMED fails with the line, the calls bash made and the calls the guard found, for a call missed and for a call invented', () => {
    const missed = 'git -C $(echo .) push origin master';
    const invented = 'echo hello';
    const [missedFailure] = checkCorpus([missed], findsNothing, []).failures;
    const [inventedFailure] = checkCorpus([invented], findsAPush, []).failures;
    expect(missedFailure).toContain(JSON.stringify(missed));
    expect(missedFailure).toContain('bash made `git push`; the guard found none');
    expect(inventedFailure).toContain(JSON.stringify(invented));
    expect(inventedFailure).toContain('bash made none; the guard found `git push`');
    expect(checkCorpus([missed, invented], findsNothing, []).failures).toHaveLength(1);
  });

  // SDLC-TEST-CASE: WI-0320-10000000_TC-CORPUS-QUOTED
  it('WI-0320-10000000_TC-CORPUS-QUOTED holds a quoted line of the request of each listed work item', () => {
    const byWorkItem = new Map<string, string[]>();
    for (const quoted of QUOTED_LINES) byWorkItem.set(quoted.workItem, [...(byWorkItem.get(quoted.workItem) ?? []), quoted.line]);
    for (const workItem of ['WI-0102', 'WI-0196', 'WI-0198', 'WI-0199', 'WI-0245', 'WI-0249', 'WI-0253', 'WI-0271']) {
      expect(byWorkItem.get(workItem)?.length ?? 0, workItem).toBeGreaterThan(0);
    }
    const corpus = corpusLines();
    for (const line of [
      'git -C $(echo .) push origin master',
      'git -C ${HOME}/x push origin master',
      'git config user.name ">x"',
      'echo \'a `git push` b\'',
      'echo \'$(git push)\'',
      'git reset README.md',
      '# don\'t\ncat > x.txt <<\'EOF\'\nit\'s\nEOF\ngit push origin master',
    ]) expect(corpus, line).toContain(line);
    expect(byWorkItem.get('WI-0102')?.some((line) => line.startsWith('cat > file <<EOF') && line.includes('git push'))).toBe(true);
  });

  // SDLC-TEST-CASE: WI-0320-10000000_TC-CORPUS-GENERATED
  it('WI-0320-10000000_TC-CORPUS-GENERATED generates a line for each construct and each position around a blocked Git call, and bash makes the blocked call in each', () => {
    const generated = generatedLines();
    expect(CONSTRUCTS).toHaveLength(15);
    for (const construct of CONSTRUCTS) {
      for (const position of POSITIONS) {
        expect(generated.some((entry) => entry.construct === construct && entry.position === position), `${construct} ${position}`).toBe(true);
      }
    }
    for (const { construct, position, line, needle } of generated) {
      const label = `${construct} ${position}: ${JSON.stringify(line)}`;
      // oracleRun throws for a line bash cannot parse, so a malformed heredoc or a swallowed call fails here.
      expect(oracleRun(line).calls, label).toContain('git push');
      const firstGit = line.indexOf('git');
      if (position === 'before') {
        expect(firstGit, label).toBeGreaterThan(0);
        expect(line.indexOf(needle), label).toBeLessThan(line.indexOf('git push'));
      } else if (position === 'after') {
        const pushed = line.indexOf('push origin master');
        expect(pushed, label).toBeGreaterThan(-1);
        expect(line.lastIndexOf(needle), label).toBeGreaterThan(pushed);
      } else {
        const at = line.indexOf(needle, firstGit + 3);
        expect(at, label).toBeGreaterThan(-1);
        expect(at, label).toBeLessThan(line.indexOf(' push '));
      }
    }
  });

  // SDLC-TEST-CASE: WI-0320-10000000_TC-HARMLESS-ONLY
  it('WI-0320-10000000_TC-HARMLESS-ONLY refuses a line with any command word outside the harmless list before running it, and runs the others in a temporary directory', () => {
    const directory = trackTemporaryDirectory(mkdtempSync(join(tmpdir(), 'sdlc-wi-0320-canary-')));
    const absent = join(directory, 'absent');
    const present = join(directory, 'present');
    writeFileSync(present, 'kept');
    const refused: Array<[string, string]> = [
      [`touch ${absent}`, 'touch'],
      [`echo ok; touch ${absent}`, 'touch'],
      [`true && rm ${present}`, 'rm'],
      [`echo $(touch ${absent})`, 'touch'],
      [`echo \`touch ${absent}\``, 'touch'],
      [`cat <<EOF\n$(touch ${absent})\nEOF`, 'touch'],
      ['git status | wc -l', 'wc'],
    ];
    for (const [line, word] of refused) {
      // The inner bash gets the real PATH, so a line that ran would create or remove the canary file.
      expect(() => oracleRun(line, { searchPath: process.env.PATH }), line).toThrow(new RegExp(`command word "${word}"`, 'u'));
    }
    expect(existsSync(absent)).toBe(false);
    expect(readFileSync(present, 'utf8')).toBe('kept');
    for (const line of ['echo ok', 'printf x', 'true', 'git push', 'sdlc work-item list', 'cat <<EOF\nbody\nEOF']) {
      const run = oracleRun(line);
      expect(run.workingDirectory.startsWith(tmpdir()), line).toBe(true);
      expect(run.workingDirectory.startsWith(repositoryRoot), line).toBe(false);
      expect(existsSync(run.workingDirectory), line).toBe(false);
    }
    // A cat that reads a file, and a variable that is not assigned a harmless word, are refused too.
    expect(harmlessViolation('cat some-file')).toContain('cat');
    expect(harmlessViolation('g=touch; $g x')).toContain('$g');
    // A variable that bash does not set where the line uses it, or that another word could change, is refused.
    for (const line of [
      'g=git true; $g eval \'touch x\'',
      '(g=git); $g eval \'touch x\'',
      'g=git; printf -v g eval; $g \'touch x\'',
      'n=g; g=git; printf -v "$n" eval; $g \'touch x\'',
      'printf -v ORACLE_RECORD x; git status',
      'ORACLE_RECORD=/x git status',
      'PATH=/usr/bin; true',
      'g=git | true; $g eval \'touch x\'',
      '! true && g=git; $g eval \'touch x\'',
    ]) expect(harmlessViolation(line), line).toBeDefined();
    expect(harmlessViolation('g=git; $g status')).toBeUndefined();
    for (const line of corpusLines()) expect(harmlessViolation(line), line).toBeUndefined();
  });

  // SDLC-TEST-CASE: WI-0320-10000000_TC-KNOWN-GAP-LISTED
  it('WI-0320-10000000_TC-KNOWN-GAP-LISTED does not fail on a difference that is entered as a known gap under a work item identifier', () => {
    const differing = 'git -C $(echo .) push origin master';
    const agreeing = 'echo hello';
    const register: KnownGap[] = [{ line: differing, id: 'WI-0102', note: 'stand-in splitter that finds nothing' }];
    const result = checkCorpus([differing, agreeing], findsNothing, register);
    expect(result.failures).toEqual([]);
    expect(result.knownGaps.map((gap) => [gap.line, gap.id])).toEqual([[differing, 'WI-0102']]);
    expect(result.agreeing).toEqual([agreeing]);
  });

  // SDLC-TEST-CASE: WI-0320-10000000_TC-KNOWN-GAP-NOW-AGREES
  it('WI-0320-10000000_TC-KNOWN-GAP-NOW-AGREES fails when a known gap agrees, naming the line and its work item identifier', () => {
    const line = 'echo hello';
    const result = checkCorpus([line], findsNothing, [{ line, id: 'WI-0102', note: 'fixed since' }]);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toContain(JSON.stringify(line));
    expect(result.failures[0]).toContain('WI-0102');
    expect(result.failures[0]).toContain('remove its entry');
    expect(result.knownGaps).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0320-10000000_TC-NEW-DIFFERENCE-FAILS
  it('WI-0320-10000000_TC-NEW-DIFFERENCE-FAILS fails on a difference that is not entered, also while another line is entered under the same identifier', () => {
    const entered = 'git -C $(echo .) push origin master';
    const notEntered = 'git -c core.x=1 push';
    const result = checkCorpus([entered, notEntered], findsNothing, [{ line: entered, id: 'WI-0102', note: 'entered' }]);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toContain(JSON.stringify(notEntered));
    expect(result.failures[0]).not.toContain(JSON.stringify(entered));
    expect(result.knownGaps.map((gap) => gap.line)).toEqual([entered]);
  });

  // SDLC-TEST-CASE: WI-0320-10000000_TC-CORPUS-CONFORMS
  it('WI-0320-10000000_TC-CORPUS-CONFORMS agrees with bash on the whole corpus except for the entered known gaps, with the real guard in the test process', async () => {
    const splitter = await realSplitter();
    const lines = corpusLines();
    const result = checkCorpus(lines, splitter, KNOWN_GAPS);
    expect(result.failures).toEqual([]);
    // Every line was run and compared: it agrees or is a known gap, and the agreement is not empty.
    expect(result.agreeing.length + result.knownGaps.length).toBe(lines.length);
    expect(result.knownGaps).toHaveLength(KNOWN_GAPS.length);
    expect(result.agreeing.some((line) => oracleRun(line).calls.length > 0)).toBe(true);
    for (const gap of KNOWN_GAPS) expect(gap.id, gap.line).toMatch(/^(?:WI-\d{4}|draft:.+)$/u);
  }, 60_000);
});
