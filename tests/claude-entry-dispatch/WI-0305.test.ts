/**
 * Tests of WI-0305: the usage report (.claude/scripts/sdlc-run-usage.mjs, through `STATE usage`) counts the finished runs of
 * sdlc-stability-improver like the runs of the other dispatched agents, and the agents it counts (DISPATCHED_AGENTS) include
 * every agent of the Agent(...) list of the entry definition (.claude/agents/sdlc-claude-entry.md).
 *
 * The usage case writes its transcripts under the system temporary directory and reads them from a temporary Git repository
 * (FIX-USAGE-REPOSITORY). The list case reads the entry definition of this checkout without writing to it (FIX-AGENT-ENTRY).
 * No test reads this repository's own .docs data; HOME points at an empty temporary directory, so no user configuration is read.
 */
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DISPATCHED_AGENTS } from '../../.claude/scripts/sdlc-run-usage.mjs';
import { runStateCommand } from '../support/orchestrator-state.js';

const execFileAsync = promisify(execFile);
const TIMEOUT = 120_000;
const ENTRY_DEFINITION = resolve(import.meta.dirname, '..', '..', '.claude', 'agents', 'sdlc-claude-entry.md');
const START = '2026-12-01T10:00:00.000Z';
const gitEnvironment = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_DATE: '@1767225600 +0000' };

const temporaryDirectories: string[] = [];
let emptyHome = '';

beforeAll(async () => {
  emptyHome = await temporaryDirectory('sdlc-wi0305-home-');
});

afterAll(async () => {
  for (const directory of temporaryDirectories) await rm(directory, { recursive: true, force: true });
});

async function temporaryDirectory(prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

/** FIX-USAGE-REPOSITORY: a temporary Git repository with one commit; its path as Git reports it. */
async function usageRepository(): Promise<string> {
  const directory = await temporaryDirectory('sdlc-wi0305-repo-');
  await execFileAsync('git', ['-C', directory, 'init', '--quiet', '--initial-branch=master'], { env: gitEnvironment });
  await execFileAsync('git', [
    '-C', directory, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid',
    'commit', '--quiet', '--allow-empty', '-m', 'fixture',
  ], { env: gitEnvironment });
  const { stdout } = await execFileAsync('git', ['-C', directory, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', env: gitEnvironment });
  return stdout.trim();
}

/** The `usage` command of the state script, run on the temporary repository with its own empty HOME. */
function usage(root: string, args: readonly string[]): Promise<{ status: number; stdout: string; stderr: string }> {
  return runStateCommand(['usage', ...args, '--repository', root], { ...gitEnvironment, HOME: emptyHome });
}

/** A subagent transcript of one session with its meta file, in Claude Code's layout: one prompt and one model turn. */
async function writeRun(transcripts: string, run: { id: string; agentType: string; prompt: readonly string[] }): Promise<void> {
  const subagents = join(transcripts, 'session-1', 'subagents');
  await mkdir(subagents, { recursive: true });
  const prompt = { type: 'user', timestamp: START, message: { role: 'user', content: run.prompt.join('\n') } };
  const turn = {
    type: 'assistant',
    timestamp: new Date(Date.parse(START) + 10_000).toISOString(),
    message: {
      id: `msg_${run.id}`, role: 'assistant', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'working' }],
      usage: { input_tokens: 3, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 5 },
    },
  };
  await writeFile(join(subagents, `agent-${run.id}.jsonl`), [prompt, turn].map((entry) => JSON.stringify(entry)).join('\n') + '\n');
  await writeFile(join(subagents, `agent-${run.id}.meta.json`), `${JSON.stringify({ agentType: run.agentType, description: run.agentType, finished: true })}\n`);
}

describe('WI-0305 usage of the stability improver and the entry agents', () => {
  // SDLC-TEST-CASE: WI-0305-10000000_TC-STABILITY-RUN-COUNTED
  it('WI-0305-10000000_TC-STABILITY-RUN-COUNTED counts a finished stability-improver run like a steward run and leaves out an agent the dispatcher does not start', async () => {
    const root = await usageRepository();
    const transcripts = await temporaryDirectory('sdlc-wi0305-transcripts-');
    // The prompt header the dispatcher builds for sdlc-stability-improver (no `Work item` line).
    await writeRun(transcripts, {
      id: 'stab01', agentType: 'sdlc-stability-improver',
      prompt: [`Repository: ${root}`, 'Primary branch: master', 'Stage: stability-improver', 'Completed since the last review: WI-0001, WI-0002'],
    });
    // An agent the dispatcher does not start, with the same stage, in the same transcripts directory.
    await writeRun(transcripts, {
      id: 'unlisted01', agentType: 'sdlc-claude-entry',
      prompt: [`Repository: ${root}`, 'Primary branch: master', 'Stage: stability-improver'],
    });

    const result = await usage(root, ['--transcripts', transcripts]);
    expect(result.status, result.stderr).toBe(0);
    const report = JSON.parse(result.stdout) as {
      runs: Array<Record<string, unknown>>;
      byAgent: Record<string, { runs: number }>;
      byStage: Record<string, { runs: number }>;
      byWorkItem: Record<string, unknown>;
    };
    expect(report.runs, 'one record, for the stability-improver run only').toHaveLength(1);
    expect(report.runs[0], 'the stability-improver record').toMatchObject({
      agent: 'sdlc-stability-improver', stage: 'stability-improver', workItemId: null, finished: true,
    });
    expect(report.byAgent['sdlc-stability-improver'], 'byAgent counts the run').toMatchObject({ runs: 1 });
    expect(report.byStage['stability-improver'], 'byStage counts the run').toMatchObject({ runs: 1 });
    expect(Object.keys(report.byAgent), 'byAgent holds no agent the dispatcher does not start').toStrictEqual(['sdlc-stability-improver']);
    expect(Object.keys(report.byWorkItem), 'the run is attributed to no work item').toStrictEqual([]);
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0305-10000000_TC-STARTABLE-AGENTS-COUNTED
  it('WI-0305-10000000_TC-STARTABLE-AGENTS-COUNTED counts every agent of the Agent(...) list of the entry definition', async () => {
    const text = await readFile(ENTRY_DEFINITION, 'utf8');
    const tools = /^tools:[ \t]*(.*)$/mu.exec(text)?.[1] ?? '';
    const names = /Agent\(([^)]*)\)/u.exec(tools)?.[1];
    expect(names, 'the Agent(...) list of the entry definition').toBeDefined();
    const startable = (names ?? '').split(',').map((name) => name.trim()).filter((name) => name.length > 0);
    expect(startable.length, 'the entry definition names agents').toBeGreaterThan(0);
    const missing = startable.filter((name) => !DISPATCHED_AGENTS.includes(name));
    expect(missing, 'agents of the entry list that the usage report does not count').toStrictEqual([]);
  }, TIMEOUT);
});
