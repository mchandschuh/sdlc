/**
 * Tests of WI-0253: the reset form of the agent guard's primary-branch replacement rule reads a single operand
 * given without `--` that names an existing path in the call's working tree, and no commit, as a path (Git
 * leaves HEAD where it is), while every other unresolved operand and the other forms of the rule stay blocked.
 * The shared helpers come from tests/support/agent-definitions.ts; the fixture helper only this file uses is
 * defined below.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanupTemporaryDirectories, fixtureRepository, git, runGuard } from '../support/agent-definitions.js';

afterEach(cleanupTemporaryDirectories);

/**
 * A fixture repository on master with a second commit and the integrator lock held in its Git common directory.
 * Untracked files: `notes.txt`, `sub/x.txt` and the files `@`, `HEAD^` and `$F` in the main checkout, and
 * `only-in-worktree.txt` in the linked worktree. README.md is a file of both checkouts.
 */
async function resetFixture(): Promise<{ readonly main: string; readonly worktree: string }> {
  const { main, worktree } = await fixtureRepository();
  await writeFile(join(main, 'README.md'), 'second\n');
  await git(main, ['commit', '--quiet', '-am', 'second']);
  await mkdir(join(main, '.git', 'sdlc-integrator.lock'));
  await mkdir(join(main, 'sub'));
  for (const file of ['notes.txt', join('sub', 'x.txt'), '@', 'HEAD^', '$F']) await writeFile(join(main, file), 'x\n');
  await writeFile(join(worktree, 'only-in-worktree.txt'), 'x\n');
  return { main, worktree };
}

/** The integrator's decision on a Bash command run from `cwd`. */
function integrator(command: string, cwd: string) {
  return runGuard('integrator', { tool_name: 'Bash', tool_input: { command }, cwd });
}

describe('WI-0253: git reset of an existing path on the primary branch', () => {
  // SDLC-TEST-CASE: WI-0253-10000000_TC-PATH-OPERANDS-ALLOWED
  it("WI-0253-10000000_TC-PATH-OPERANDS-ALLOWED allows git reset of an existing path in the call's working tree on master, from the main checkout and from the linked worktree", async () => {
    const { main, worktree } = await resetFixture();
    const cases: Array<[string, string]> = [
      ['git reset README.md', main],
      ['git reset sub', main],
      ['git -C sub reset x.txt', main],
      [`git -C ${main} reset notes.txt`, worktree],
      [`cd ${main} && git reset notes.txt`, worktree],
    ];
    const decisions: Record<string, number> = {};
    for (const [command, cwd] of cases) decisions[`${command} in ${cwd === main ? 'main' : 'worktree'}`] = (await integrator(command, cwd)).status;
    expect(decisions, 'every call is allowed (status 0)').toEqual(Object.fromEntries(Object.keys(decisions).map((key) => [key, 0])));
    expect(Object.keys(decisions)).toHaveLength(5);
  });

  // SDLC-TEST-CASE: WI-0253-10000000_TC-UNRESOLVED-OPERANDS-BLOCKED
  it("WI-0253-10000000_TC-UNRESOLVED-OPERANDS-BLOCKED keeps blocking a missing path, a shell expansion, cut-short words, a path outside the call's directory and an operand followed by --", async () => {
    const { main, worktree } = await resetFixture();
    const cases: Array<[string, string]> = [
      ['git reset nosuch.md', main],
      ['git reset "$F"', main],
      ['git reset @{1}', main],
      ['git reset HEAD^{/second}', main],
      ['git reset x.txt', main],
      ['git reset README.md --', main],
      [`git -C ${main} reset only-in-worktree.txt`, worktree],
    ];
    for (const [command, cwd] of cases) {
      const result = await integrator(command, cwd);
      expect(result.status, `${command} in ${cwd === main ? 'main' : 'worktree'}`).toBe(2);
      expect(result.stderr, command).toContain('master');
      expect(result.stderr, command).toContain('never amended or replaced');
    }
  });

  // SDLC-TEST-CASE: WI-0253-10000000_TC-OTHER-FORMS-UNCHANGED
  it('WI-0253-10000000_TC-OTHER-FORMS-UNCHANGED keeps blocking update-ref and branch -f of master to a target that names an existing path', async () => {
    const { main, worktree } = await resetFixture();
    const cases: Array<[string, string]> = [
      ['git update-ref refs/heads/master README.md', main],
      ['git branch -f master README.md', worktree],
    ];
    for (const [command, cwd] of cases) {
      const result = await integrator(command, cwd);
      expect(result.status, `${command} in ${cwd === main ? 'main' : 'worktree'}`).toBe(2);
      expect(result.stderr, command).toContain('master');
      expect(result.stderr, command).toContain('never amended or replaced');
    }
  });
});
