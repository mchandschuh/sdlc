/**
 * Tests of WI-0328: the agent guard lets the reading and integrating roles run `rebase-compare` of the state script, and
 * the integrator and rebaser definitions, SKILL.md section 7 and the reviewer's Re-review section state that a rebase that
 * stopped on a conflict is merged without a re-review when that comparison reports the change `identical`. The shared
 * helpers come from tests/support/agent-definitions.ts.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { agentBody, cleanupTemporaryDirectories, fixtureRepository, flat, git, markdownSection, repositoryRoot, runGuard } from '../support/agent-definitions.js';

afterEach(cleanupTemporaryDirectories);

const GUARD_TIMEOUT_MS = 60_000;
const STATE_SCRIPT = join(repositoryRoot, '.claude', 'scripts', 'sdlc-orchestrator-state.mjs');

/** The Gate of stage `integrate`, split into its numbered steps and bullets, each with its whitespace collapsed. */
function gateItems(body: string): string[] {
  const lines = body.split('\n');
  const start = lines.findIndex((line) => line.startsWith('### Gate'));
  if (start === -1) return [];
  const end = lines.findIndex((line, index) => index > start && /^#{1,3} /u.test(line));
  return lines.slice(start + 1, end === -1 ? undefined : end).join('\n').split(/\n(?=\s*(?:\d+\.|-) )/u).map((item) => flat(item).trim()).filter(Boolean);
}

/** The Gate bullet of the integrator that decides about a rebase that stopped on a conflict. */
async function integratorConflictItem(): Promise<string> {
  return gateItems(await agentBody('sdlc-integrator.md')).find((item) => item.includes('rebase that stopped on a conflict') && item.includes('`STATE rebase-compare')) ?? '';
}

const COMPARE_CALL = '`STATE rebase-compare --old-base <old base> --accepted-tip <old tip> --rebased-tip "$(git rev-parse HEAD)" --primary <primary>`';

describe('the agent guard and rebase-compare (WI-0328)', { timeout: GUARD_TIMEOUT_MS }, () => {
  // SDLC-TEST-CASE: WI-0328-10000000_TC-GUARD-READ-ONLY
  it('WI-0328-10000000_TC-GUARD-READ-ONLY the agent guard allows rebase-compare for read-only and integrating roles', async () => {
    const { main, worktree } = await fixtureRepository();
    const commit = await git(main, ['rev-parse', 'HEAD']);
    const call = `node ${STATE_SCRIPT} rebase-compare --old-base ${commit} --accepted-tip ${commit} --rebased-tip ${commit} --primary master`;
    for (const role of ['read-only', 'reviewer', 'strategy-reviewer', 'integrator', 'rebaser']) {
      for (const cwd of [main, worktree]) {
        const result = await runGuard(role, { tool_name: 'Bash', tool_input: { command: call }, cwd });
        expect(result.status, `${role} in ${cwd}: ${result.stderr}`).toBe(0);
      }
    }
  });
});

describe('the integrator and the conflict rule (WI-0328)', () => {
  // SDLC-TEST-CASE: WI-0328-10000000_TC-INTEGRATOR-IDENTICAL-MERGES
  it('WI-0328-10000000_TC-INTEGRATOR-IDENTICAL-MERGES the integrator gates and merges a conflicted rebase that the comparison finds identical, without a re-review', async () => {
    const item = await integratorConflictItem();
    expect(item, 'the conflicted-rebase item names the comparison').not.toBe('');
    expect(item, 'the comparison with every option').toContain(COMPARE_CALL);
    expect(item, 'old base and old tip noted before the rebase').toMatch(/with the old base and the old tip you noted before the rebase/u);
    expect(item, 'after the suite of step 2').toMatch(/Once the test suite passes on the rebased branch, run `STATE rebase-compare/u);
    expect(item, 'identical goes on to step 4 and merges in the same run').toMatch(
      /When it exits 0 and reports `identical`, run no `STATE rereview`: go on to step 4, and when every gate passes, merge, in the same run\./u,
    );
    expect(item.indexOf('`STATE rebase-compare'), 'the comparison comes before the re-review').toBeLessThan(item.indexOf('`STATE rereview --work-item'));
  });

  // SDLC-TEST-CASE: WI-0328-10000000_TC-INTEGRATOR-DIFFERENT-REREVIEW
  it('WI-0328-10000000_TC-INTEGRATOR-DIFFERENT-REREVIEW a difference or a failed comparison keeps the integrator\'s re-review', async () => {
    const item = await integratorConflictItem();
    expect(item, 'any other exit status leads to the re-review of today').toContain(
      'When it exits with any other status, whether it reports `different` or fails, record the re-review with '
        + '`STATE rereview --work-item <ID> --tip "$(git rev-parse HEAD)" --by sdlc-integrator --file <f> [--file <f> ...]`, '
        + 'naming the shared files and every other file whose conflict you resolved, release the lock, report `re-review-required` with those files, and stop. Do not merge.',
    );
    const rereviews = gateItems(await agentBody('sdlc-integrator.md')).filter((entry) => entry.includes('`STATE rereview --work-item'));
    expect(rereviews, 'exactly one Gate item records a re-review').toHaveLength(1);
    for (const entry of rereviews) expect(entry, 'a re-review is recorded only for a rebase that stopped on a conflict').toContain('rebase that stopped on a conflict');
  });

  // SDLC-TEST-CASE: WI-0328-10000000_TC-MERGE-PARAGRAPH
  it('WI-0328-10000000_TC-MERGE-PARAGRAPH the merge commit of an identical conflicted rebase names the resolution beside the shared files', async () => {
    const merge = markdownSection(await agentBody('sdlc-integrator.md'), '### Merge');
    const shared = merge.indexOf('a `Shared files:` paragraph naming each of them');
    const resolved = merge.indexOf('a `Resolved conflicts:` paragraph');
    const landed = merge.indexOf('a `Landed records:` paragraph');
    expect(shared, 'the shared-files paragraph').toBeGreaterThan(-1);
    expect(resolved, 'the resolved-conflicts paragraph').toBeGreaterThan(shared);
    expect(landed, 'the landed-records paragraph comes after it').toBeGreaterThan(resolved);
    const paragraph = merge.slice(shared, landed);
    expect(paragraph, 'given when Gate step 3 found a conflicted rebase identical').toMatch(/when Gate step 3 found a rebase that stopped on a conflict identical/u);
    expect(paragraph, 'names every file whose conflict was resolved').toMatch(/names every file whose conflict was resolved/u);
    expect(paragraph, 'the accepted tip and the rebased tip').toMatch(/the accepted tip \(the old tip\) and the rebased tip/u);
    expect(paragraph, 'says that the comparison found the change identical').toMatch(/says that `STATE rebase-compare` found the change identical/u);
    expect(merge.indexOf('then the trailer', resolved), 'the trailer still follows').toBeGreaterThan(resolved);
  });
});

describe('the rule in the guide, the reviewer and the rebaser (WI-0328)', () => {
  // SDLC-TEST-CASE: WI-0328-10000000_TC-RULE-GUIDE-AND-REVIEWER
  it('WI-0328-10000000_TC-RULE-GUIDE-AND-REVIEWER SKILL.md section 7 and the reviewer state the identical exception of the conflict rule', async () => {
    const guide = markdownSection(await readFile(join(repositoryRoot, 'SKILL.md'), 'utf8'), '## 7.');
    const reviewer = markdownSection(await agentBody('sdlc-reviewer.md'), '## Re-review');
    const integrator = await integratorConflictItem();
    expect(guide, 'section 7').not.toBe('');
    expect(reviewer, 'the Re-review section').not.toBe('');
    expect(guide, 'SKILL.md names the command of the state script').toContain('`rebase-compare`');
    expect(guide, 'SKILL.md: identical is merged without a re-review, otherwise a re-review').toMatch(
      /A rebase that stopped on a conflict requires a re-review of the rebased branch, unless `rebase-compare` of the state script reports the rebased change `identical` to the accepted change: then it is merged without a re-review/u,
    );
    expect(reviewer, 'the reviewer names the command').toContain('`STATE rebase-compare`');
    expect(reviewer, 'the reviewer: identical is merged without a re-review').toMatch(/so is a rebase that stopped on a conflict when `STATE rebase-compare` reports the change `identical`/u);
    expect(reviewer, 'the reviewer: any other conflicted rebase is re-reviewed').toMatch(/any other rebase that stopped on a conflict requires this re-review/u);
    expect(integrator, 'the integrator: needs a re-review unless identical').toMatch(/needs a re-review, unless `STATE rebase-compare` reports the change `identical`/u);
    for (const [name, text] of [['SKILL.md', guide], ['the reviewer', reviewer], ['the integrator', integrator]] as const) {
      expect(text, `${name} no longer requires a re-review however the conflict was resolved`).not.toContain('however the conflict was resolved');
    }
  });

  // SDLC-TEST-CASE: WI-0328-10000000_TC-REBASER
  it('WI-0328-10000000_TC-REBASER the rebaser records a re-review only when the comparison does not report identical', async () => {
    const section = markdownSection(await agentBody('sdlc-rebaser.md'), '## When every gate passes');
    expect(section, 'the section exists').not.toBe('');
    expect(section, 'the comparison with every option').toContain(COMPARE_CALL);
    expect(section, 'identical records no re-review and reports the resolution').toMatch(
      /When it exits 0 and reports `identical`, run no `STATE rereview` and report `identical` with the files whose conflict you resolved, the old tip and the rebased tip, and stop\./u,
    );
    expect(section, 'any other status records the re-review').toContain('When it exits with any other status, whether it reports `different` or fails, record the re-review.');
    expect(section, 'with the files').toContain(
      '`STATE rereview --work-item <ID> --tip "$(git rev-parse HEAD)" --by sdlc-rebaser --file <f> [--file <f> ...]`, '
        + 'naming the shared files and every other file whose conflict you resolved',
    );
    expect(section, 'and reports re-review-required').toContain('Report `re-review-required` with those files');

    const guide = markdownSection(await readFile(join(repositoryRoot, 'SKILL.md'), 'utf8'), '## 7.');
    expect(guide, 'SKILL.md: the rebaser records the re-review only when the change is not identical').toMatch(
      /it records `STATE rereview` only when `rebase-compare` does not report the change identical/u,
    );
    expect(guide, 'SKILL.md: an identical result returns to the integrator without a re-review').toMatch(
      /a rebased branch whose change `rebase-compare` finds identical returns to the integrator without a re-review/u,
    );
  });
});
