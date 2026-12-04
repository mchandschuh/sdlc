/**
 * Tests of WI-0275: the guard role `rebaser`, the sdlc-rebaser definition, the dispatcher, integrator and implementer
 * definitions that run the branch refresher, verify a refreshed branch and re-review a handoff fix, and SKILL.md
 * section 7. The shared helpers come from tests/support/agent-definitions.ts.
 */
import { execFile } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { agentBody, cleanupTemporaryDirectories, definitionSection, fixtureRepository, flat, git, loadAgents, markdownSection, repositoryRoot, runGuard } from '../support/agent-definitions.js';

afterEach(cleanupTemporaryDirectories);

const execFileAsync = promisify(execFile);
const GUARD_TIMEOUT_MS = 60_000;

/** The root of every Bash and Write decision of the rebaser, with the text a decision is made on. */
function bash(command: string, cwd: string): { tool_name: string; tool_input: { command: string }; cwd: string } {
  return { tool_name: 'Bash', tool_input: { command }, cwd };
}

function write(tool: 'Write' | 'Edit', filePath: string, cwd: string): { tool_name: string; tool_input: { file_path: string }; cwd: string } {
  return { tool_name: tool, tool_input: { file_path: filePath }, cwd };
}

describe('the rebaser guard role (WI-0275)', { timeout: GUARD_TIMEOUT_MS }, () => {
  // SDLC-TEST-CASE: WI-0275-10000000_TC-REBASER-GUARD
  it('WI-0275-10000000_TC-REBASER-GUARD the rebaser guard role allows only the rebase and conflict edits in a context worktree', async () => {
    const { main, worktree } = await fixtureRepository();
    // A rebase of the worktree's branch that stops on a conflict in README.md, as the sdlc-rebaser meets it.
    await writeFile(join(worktree, 'README.md'), 'fixture, changed on the branch\n');
    await git(worktree, ['commit', '--quiet', '-am', 'branch changes README.md']);
    await writeFile(join(main, 'README.md'), 'fixture, changed on master\n');
    await git(main, ['commit', '--quiet', '-am', 'master changes README.md']);
    const rebase = await execFileAsync('git', ['-C', worktree, 'rebase', 'master']).then(() => 0, (error: { code?: number }) => error.code ?? 1);
    expect(rebase, 'the fixture rebase stops on a conflict').not.toBe(0);
    const commit = await git(main, ['rev-parse', 'HEAD']);

    const allowedInWorktree = [
      'git rebase master', 'GIT_EDITOR=true git rebase --continue', 'git rebase --skip', 'git rebase --abort', 'git add README.md', `git reset --hard ${commit}`,
    ];
    for (const command of allowedInWorktree) expect((await runGuard('rebaser', bash(command, worktree))).status, `allowed: ${command}`).toBe(0);
    const blockedInWorktree = ['git merge master', `git cherry-pick ${commit}`, 'git commit -m x', 'git switch master', 'git checkout master'];
    for (const command of blockedInWorktree) expect((await runGuard('rebaser', bash(command, worktree))).status, `blocked: ${command}`).toBe(2);
    for (const command of ['git rebase other', 'git reset --hard HEAD~1']) {
      expect((await runGuard('rebaser', bash(command, main))).status, `blocked on the primary branch's checkout: ${command}`).toBe(2);
    }

    const conflicted = join(worktree, 'README.md');
    for (const tool of ['Write', 'Edit'] as const) {
      expect((await runGuard('rebaser', write(tool, conflicted, worktree))).status, `${tool} of the conflicted file`).toBe(0);
      expect((await runGuard('rebaser', write(tool, join(worktree, 'other.txt'), worktree))).status, `${tool} of another file of the worktree`).toBe(2);
      expect((await runGuard('rebaser', write(tool, join(main, 'README.md'), main))).status, `${tool} of a file in the main checkout`).toBe(2);
    }
  });
});

describe('the sdlc-rebaser definition and the definitions that wire it (WI-0275)', () => {
  // SDLC-TEST-CASE: WI-0275-10000000_TC-REBASER-DEFINITION
  it('WI-0275-10000000_TC-REBASER-DEFINITION the sdlc-rebaser definition is wired to its guard role and the dispatcher, and states its single job and its exits', async () => {
    const agents = await loadAgents();
    const rebaser = agents.find((agent) => agent.file === 'sdlc-rebaser.md');
    expect(rebaser, 'the definition exists').toBeDefined();
    expect(rebaser?.frontmatter.name).toBe('sdlc-rebaser');
    const hooks = JSON.stringify(rebaser?.frontmatter.hooks);
    expect(hooks, 'the guard command ends with the role and the agent').toContain('sdlc-agent-guard.mjs\\" rebaser --agent sdlc-rebaser');
    const guard = await import(join(repositoryRoot, '.claude', 'hooks', 'sdlc-agent-guard.mjs')) as { ROLES: string[] };
    expect(guard.ROLES, 'the guard knows the role').toContain('rebaser');
    const dispatcher = agents.find((agent) => agent.file === 'sdlc-claude-entry.md');
    expect(String(dispatcher?.frontmatter.tools), 'the dispatcher may start it').toMatch(/Agent\([^)]*\bsdlc-rebaser\b[^)]*\)/u);

    const body = flat(rebaser?.body ?? '');
    const statements = [
      '## Rebase the branch onto the primary branch',
      'Work in the work item\'s linked worktree',
      '`git rebase <primary>`',
      'Edit only a file with an unresolved conflict',
      'Every gate and full-suite run goes through `STATE gate-run --work-item <ID> --agent sdlc-rebaser --command "<command>"`',
      '`STATE rereview --work-item <ID> --tip "$(git rev-parse HEAD)" --by sdlc-rebaser --file <f> [--file <f> ...]`',
      'naming the shared files and every other file whose conflict you resolved',
      'Restore the old tip first (`git reset --hard <old tip>`), then hand the branch to a fresh implementer with `STATE handoff --work-item <ID> --reason "<one line>"`',
      'You never review, you never merge, and you never change the primary branch',
      'You never push, tag, or use `--no-verify`',
    ];
    for (const statement of statements) expect(body, statement).toContain(statement);
    expect(body, 'it names no lock command of its own').not.toContain('STATE lock');
  });

  // SDLC-TEST-CASE: WI-0275-10000000_TC-DEFINITION-WIRING
  it('WI-0275-10000000_TC-DEFINITION-WIRING the dispatcher, integrator and implementer definitions run the refresher, verify refreshed branches and re-review handoff fixes', async () => {
    const dispatcher = await agentBody('sdlc-claude-entry.md');
    const start = definitionSection(dispatcher, 'Start');
    expect(start, 'a Monitor on the refresher').toMatch(/Start a fourth Monitor on `node SCRIPTS\/sdlc-branch-refresher\.mjs`/u);
    expect(flat(start), 'it reports the lines').toContain('Report each `conflict`, `gates-failed`, `skipped` and `error` line to the user');
    expect(flat(start), 'the filer step is kept').toContain('Start a second Monitor on `node SCRIPTS/sdlc-request-filer.mjs`. It files the request drafts the user approved');
    const ask = flat(definitionSection(dispatcher, 'Ask the user (AskUserQuestion), never decide'));
    expect(ask, 'the stale branch lock answer').toContain('`unlock --name branch --work-item <ID> --owner sdlc-claude-entry --override "<the user\'s answer>"`');
    expect(ask, 'the WI-0127 stale-lock text is kept').toContain('- stale lock: `unlock --name <integrator|main-checkout|steward> --owner sdlc-claude-entry --override "<the user\'s answer>"`');

    const integrator = await agentBody('sdlc-integrator.md');
    const gate = markdownSection(integrator, '### Gate (in the work item\'s worktree)');
    const rule = gate.slice(0, gate.indexOf(' 1. If the primary branch is already an ancestor'));
    expect(rule, 'the rule comes before Gate step 1').toContain('unless your prompt has a `User decision:` line, run `STATE refreshed --work-item <ID>` first');
    expect(rule).toContain('When it exits 0');
    expect(rule).toContain('you neither rebase nor run a configured gate');
    expect(rule).toContain('The recorded `tip` is the gated tip');
    expect(rule).toContain('the record\'s `sharedFiles` are the shared files');
    expect(rule).toContain('Run `STATE validate --work-item <ID>` and `sdlc hook precommit testCase`');
    expect(rule, 'the rule names no re-review command and takes no lock').not.toMatch(/STATE rereview|STATE lock/u);
    expect(gate, 'Gate step 1 keeps its text').toContain('1. If the primary branch is already an ancestor of the context branch (`git merge-base --is-ancestor <primary> HEAD`), go to step 4. Otherwise rebase the context branch onto the primary branch');
    for (const step of ['2. On conflict, attempt one resolution', '3. Re-review. List the files the primary branch changed', '4. Run every command that `STATE gates --work-item <ID>` prints', '5. Run `sdlc work-item merge-check --work-item <ID>`']) {
      expect(gate, step).toContain(step);
    }

    const implementer = await agentBody('sdlc-implementer.md');
    const rework = markdownSection(implementer, '## Rework (stage `rework`)');
    expect(rework, 'the brief may come from three agents').toContain('the integrator, the rebaser or the branch refresher could not bring this branch up to date with the primary branch');
    expect(rework).toContain('fix what each failing gate of the brief reports');
    expect(rework, 'the re-review names every file resolved and changed').toContain('naming every file whose conflict you resolved and every file you changed to make the gates pass, so that the fix is re-reviewed');
  });

  // SDLC-TEST-CASE: WI-0275-10000000_TC-SKILL-GUIDE
  it('WI-0275-10000000_TC-SKILL-GUIDE SKILL.md section 7 describes the branch refresher and the rebaser', async () => {
    const skill = await readFile(join(repositoryRoot, 'SKILL.md'), 'utf8');
    const start = skill.indexOf('\n## 7. ');
    const end = skill.indexOf('\n## 8. ');
    expect(start, 'section 7 exists').toBeGreaterThan(0);
    const section = flat(skill.slice(start, end));
    expect(section).toContain('sdlc-branch-refresher.mjs');
    expect(section).toContain('keeps `integrate` branches rebased and tested');
    expect(section).toContain('It moves a branch only after a clean rebase with passing gates, which needs no re-review');
    expect(section).toMatch(/A rebase that stops on a conflict leaves the branch as it was and puts the work item in the dispatch stage `rebase`, for the sdlc-rebaser agent/u);
    expect(section).toContain('and then the work item goes to the reviewer for a re-review and, once accepted, to the integrator');
    expect(section).toContain('Only implementers (rebasing their context branch), the branch refresher and the rebaser (rebasing a context branch), planners');
    expect(section, 'the WI-0122 rule stays').toContain('A rebase that finished without stopping on a conflict, with every gate passing on the rebased tip, is merged without a re-review');
  });
});
