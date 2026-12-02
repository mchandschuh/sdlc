/**
 * Helpers for tests about the agent definitions under .claude/agents/ and about the agent guard (WI-0203).
 *
 * A work item that adds such a test puts it in `tests/agent-definitions/<work-item id>.test.ts`, a file of its
 * own, and takes the shared helpers from this module, so two work items never insert at the same line of
 * tests/agent-definitions.test.ts. These are copies of that file's definition-reading and guard-running
 * helpers; that file keeps its own definitions and is not written. A helper only one work item uses stays in
 * that work item's file. The pinned lists of tests/agent-definitions.test.ts (the expected agents and the
 * planned commands) are not copied: they stay where they are.
 */
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import YAML from 'yaml';

const execFileAsync = promisify(execFile);

/** The root of the checkout under test. */
export const repositoryRoot = resolve(import.meta.dirname, '..', '..');
export const agentsDirectory = join(repositoryRoot, '.claude', 'agents');
export const guardPath = join(repositoryRoot, '.claude', 'hooks', 'sdlc-agent-guard.mjs');

const temporaryDirectories: string[] = [];

/** Registers a temporary directory that cleanupTemporaryDirectories() removes. */
export function trackTemporaryDirectory(directory: string): string {
  temporaryDirectories.push(directory);
  return directory;
}

/** Removes every directory registered with trackTemporaryDirectory() or created by fixtureRepository(); call it from `afterEach`. */
export async function cleanupTemporaryDirectories(): Promise<void> {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
}

export interface AgentDefinition {
  readonly file: string;
  readonly frontmatter: Record<string, unknown>;
  readonly body: string;
}

/** Every definition file under .claude/agents/, sorted by file name, with its frontmatter and body. */
export async function loadAgents(): Promise<AgentDefinition[]> {
  const files = (await readdir(agentsDirectory)).filter((file) => file.endsWith('.md')).sort();
  return Promise.all(files.map(async (file) => {
    const text = await readFile(join(agentsDirectory, file), 'utf8');
    const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/u.exec(text);
    if (!match) throw new Error(`${file} has no YAML frontmatter`);
    return { file, frontmatter: YAML.parse(match[1]) as Record<string, unknown>, body: match[2] };
  }));
}

/** The body of one agent definition; '' when there is none of that name. */
export async function agentBody(file: string): Promise<string> {
  return (await loadAgents()).find((agent) => agent.file === file)?.body ?? '';
}

/** `text` with every run of whitespace, including line breaks, collapsed to one space. */
export function flat(text: string): string {
  return text.replace(/\s+/gu, ' ');
}

/**
 * The text of the Markdown section whose heading line starts with `heading`, up to the next heading of the
 * same or a higher level, with its whitespace collapsed by flat().
 */
export function markdownSection(body: string, heading: string): string {
  const level = /^#+/u.exec(heading)?.[0].length ?? 2;
  const lines = body.split('\n');
  const start = lines.findIndex((line) => line.startsWith(heading));
  if (start === -1) return '';
  const end = lines.findIndex((line, index) => index > start && /^#+ /u.test(line) && (/^#+/u.exec(line)?.[0].length ?? 0) <= level);
  return flat(lines.slice(start, end === -1 ? undefined : end).join('\n'));
}

/** The `## <heading>` section of a definition body, up to the next `## ` heading, with its line breaks kept before list items. */
export function definitionSection(body: string, heading: string): string {
  const start = body.indexOf(`\n## ${heading}\n`);
  if (start < 0) return '';
  const end = body.indexOf('\n## ', start + 1);
  return body.slice(start, end < 0 ? undefined : end).replace(/[ \t]*\n[ \t]*(?!- |\d+\. )/gu, ' ');
}

/** The top-level `- ` bullets of a section, each on one line. */
export function sectionBullets(section: string): string[] {
  return section.split(/\n- /u).slice(1).map((bullet) => bullet.trim());
}

/** The `## ` sections of a definition body, each with its whitespace collapsed by flat(). */
export function bodySections(body: string): string[] {
  return body.split(/\n(?=## )/u).map(flat);
}

export interface GuardResult {
  readonly status: number;
  readonly stderr: string;
}

interface GuardModule {
  /** Returns undefined to allow the hook input, or the reason the guard blocks it. */
  decide(role: string, input: unknown, agent?: string): string | undefined;
}

let guardModule: Promise<GuardModule> | undefined;

/**
 * Decides one (role, hook input) case with the guard's own exported `decide`, in the test process. The status
 * is the one the guard's command-line entry exits with: 2 when `decide` returns a reason, 0 when it returns
 * undefined. The input is handed over as the guard parses it from its JSON stdin, and no `--agent` is passed.
 */
export async function runGuard(role: string, input: unknown): Promise<GuardResult> {
  const guardModulePath = guardPath;
  guardModule ??= import(guardModulePath) as Promise<GuardModule>;
  const { decide } = await guardModule;
  const reason = decide(role, JSON.parse(JSON.stringify(input)) as unknown);
  return { status: reason === undefined ? 0 : 2, stderr: reason ?? '' };
}

/** The trimmed standard output of `git -C <directory> <args>`. */
export async function git(directory: string, args: readonly string[]): Promise<string> {
  return (await execFileAsync('git', ['-C', directory, ...args], { encoding: 'utf8' })).stdout.trim();
}

/** A temporary repository on master with one linked worktree on branch WI-0001-feature; removed by cleanupTemporaryDirectories(). */
export async function fixtureRepository(): Promise<{ readonly main: string; readonly worktree: string }> {
  const base = trackTemporaryDirectory(await mkdtemp(join(tmpdir(), 'sdlc-agent-guard-')));
  const main = join(base, 'main');
  const worktree = join(base, 'worktree');
  await mkdir(join(main, 'fixture-work-items', 'WI-0001'), { recursive: true });
  await execFileAsync('git', ['init', '--quiet', '--initial-branch=master', main]);
  await git(main, ['config', 'user.name', 'agent guard tests']);
  await git(main, ['config', 'user.email', 'agent-guard-tests@example.invalid']);
  await writeFile(join(main, 'README.md'), 'fixture\n');
  await git(main, ['add', '--', 'README.md']);
  await git(main, ['commit', '--quiet', '-m', 'fixture']);
  await git(main, ['worktree', 'add', '--quiet', '-b', 'WI-0001-feature', worktree]);
  return { main, worktree };
}
