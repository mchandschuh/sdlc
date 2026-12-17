/**
 * Tests of WI-0315: the steward definition has a review read every registered repository, not only the one in its
 * prompt, name how each repository uses sdlc as evidence, require one process-review section per repository read, and
 * record steward coverage for every repository whose evidence it read (none without steward state).
 */
import { describe, expect, it } from 'vitest';
import { agentBody, flat, markdownSection } from '../support/agent-definitions.js';

const EVIDENCE = '## Evidence (read it; never assume)';
const RECORD = '## Record';

async function section(heading: string): Promise<string> {
  return markdownSection(await agentBody('sdlc-steward.md'), heading);
}

describe('WI-0315 steward definition', () => {
  // SDLC-TEST-CASE: WI-0315-10000000_TC-REPOSITORIES-LIST
  it('WI-0315-10000000_TC-REPOSITORIES-LIST the steward definition names the repository in the prompt and every registered repository whose directory exists, one review per Git common directory', async () => {
    const evidence = await section(EVIDENCE);
    expect(evidence, 'the repository in the prompt').toMatch(/\bthe repository named in your prompt\b/u);
    expect(evidence, 'the registry, listed with sdlc repository list').toContain('every entry of the registry that `sdlc repository list --json` prints');
    expect(evidence, 'only entries whose directory exists').toMatch(/\bwhose `root` directory exists\b/u);
    expect(evidence, 'one review per Git common directory').toMatch(/\bone review per Git common directory\b/u);
  });

  // SDLC-TEST-CASE: WI-0315-10000000_TC-SKIPPED-ENTRIES
  it('WI-0315-10000000_TC-SKIPPED-ENTRIES the steward definition skips an entry with a missing directory and a linked worktree of a listed repository, and names each in the process review', async () => {
    const evidence = await section(EVIDENCE);
    expect(evidence, 'skips an entry whose directory is missing').toMatch(/\bSkip an entry whose directory is missing\b/u);
    expect(evidence, 'skips a linked worktree of a repository already listed').toMatch(/\band an entry that is a linked worktree of a repository already listed\b/u);
    expect(evidence, 'names each skipped entry in the process review').toMatch(/\bname each skipped entry in the process review\b/u);
  });

  // SDLC-TEST-CASE: WI-0315-10000000_TC-EVIDENCE-PER-REPOSITORY
  it('WI-0315-10000000_TC-EVIDENCE-PER-REPOSITORY the steward definition names the binding comparison, the repository\'s own orchestrator configuration and STATE usage as evidence of each repository, and keeps today\'s evidence', async () => {
    const body = await agentBody('sdlc-steward.md');
    const evidence = markdownSection(body, EVIDENCE);
    expect(evidence, 'the binding compared with the sdlc version the review runs from').toMatch(
      /`\.sdlc\/binding\.json` \(for a repository not rebound yet, the legacy pin `\.sdlc\/version\.json`\) compared with the sdlc version the review runs from/u,
    );
    expect(evidence, 'or that it is the sdlc repository itself').toMatch(/\bthat the repository is the sdlc repository itself\b/u);
    expect(evidence, 'its own committed orchestrator configuration when it exists').toMatch(/`\.sdlc\/config\.json`, the repository's own committed orchestrator configuration, when it exists/u);
    expect(evidence, 'STATE usage for the repository').toContain('`STATE usage --repository <path>`');
    expect(evidence, 'keeps the event-log bullet').toContain('The orchestrator event log, `<git-common-dir>/sdlc-orchestrator/events.jsonl`');
    expect(evidence, 'keeps the strategy-review bullet').toContain('Strategy-review findings, committed under `.docs/work-items/<ID>/strategy-review/`');
    expect(evidence, 'keeps the transcripts bullet').toContain('Claude Code transcripts under `~/.claude/projects/`');
    expect(body, 'names no .claude/sdlc-orchestrator.json').not.toContain('.claude/sdlc-orchestrator.json');
  });

  // SDLC-TEST-CASE: WI-0315-10000000_TC-SECTION-PER-REPOSITORY
  it('WI-0315-10000000_TC-SECTION-PER-REPOSITORY the steward definition requires one process-review section per repository with its directory name, window, events read and issues', async () => {
    const record = await section(RECORD);
    const sentence = flat(
      'The process review has one section per repository read, headed by the repository\'s directory name, which states its evidence window, the number of events read, and its issues, or that it had no events in the window.',
    );
    expect(record).toContain(sentence);
  });

  // SDLC-TEST-CASE: WI-0315-10000000_TC-COVERAGE-OTHER-REPOSITORIES
  it('WI-0315-10000000_TC-COVERAGE-OTHER-REPOSITORIES the steward definition records coverage for each other repository read from the preview\'s completedSinceReview with STATE steward-reviewed --repository', async () => {
    const record = await section(RECORD);
    expect(record, 'still records the prompt repository\'s work items').toContain('`STATE steward-reviewed --repository <the repository in your prompt> --work-item <ID>');
    expect(record, 'with every work item named in your prompt').toContain('with every work item named in your prompt');
    expect(record, 'for each other repository read').toMatch(/\bFor each repository you read other than the one in your prompt\b/u);
    expect(record, 'takes the work items from the preview run with --repository').toMatch(
      /`steward\.completedSinceReview` of the output of `node "\$\(cd "\$HOME\/\.claude\/agents" && pwd -P\)\/\.\.\/scripts\/sdlc-dispatch-preview\.mjs" --repository <path>`/u,
    );
    expect(record, 'runs steward-reviewed for that repository').toContain('`STATE steward-reviewed --repository <path> --work-item <ID> [--work-item <ID> ...]`');
  });

  // SDLC-TEST-CASE: WI-0315-10000000_TC-COVERAGE-NO-BASELINE
  it('WI-0315-10000000_TC-COVERAGE-NO-BASELINE the steward definition makes no coverage call for a repository without steward state and says so in the process review', async () => {
    const record = await section(RECORD);
    expect(record, 'names the missing-baseline classification').toContain('`steward-baseline-missing`');
    expect(record, 'makes no coverage call for it').toMatch(/\bgets no `STATE steward-reviewed` call\b/u);
    expect(record, 'says so in the process review').toMatch(/\band the process review says so\b/u);
  });
});
