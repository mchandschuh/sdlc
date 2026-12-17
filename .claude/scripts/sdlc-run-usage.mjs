// Builds the usage records of the agent runs the dispatcher started in a repository, from their Claude
// Code subagent transcripts, and sums them per agent, stage and work item. Read-only: it writes no file.
//
// A run is `<transcripts>/<session>/subagents/agent-<id>.jsonl` whose `agent-<id>.meta.json` names one of
// the dispatched agents as `agentType`, and whose prompt (the first user entry) starts with the sdlc prompt
// header the dispatcher builds, with `Repository: <main working tree>`.
//
// From a transcript only these are read: the header lines Repository, Work item, Stage, Round and Task;
// each entry's `timestamp`; and of the assistant entries `message.id`, `message.model` and the four token
// counts of `message.usage`. Header values are printed only when they have the expected shape, timestamps
// are printed as normalized ISO dates, and an unreadable file or line is skipped without an error, so no
// other transcript content can reach the output.

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const DISPATCHED_AGENTS = [
  'sdlc-work-item-scorer', 'sdlc-planner', 'sdlc-strategy-reviewer', 'sdlc-implementer', 'sdlc-reviewer', 'sdlc-scope-request-reviewer', 'sdlc-integrator',
  'sdlc-steward', 'sdlc-stability-improver', 'sdlc-request-acceptor', 'sdlc-rebaser',
];

const SYNTHETIC_MODEL = '<synthetic>';
const HEADER_LINE = /^[A-Z][A-Za-z -]*:(?: |$)/u;
const HEADER_VALUES = {
  workItemId: { key: 'Work item', shape: /^[A-Z]{1,10}-[0-9]+$/u },
  stage: { key: 'Stage', shape: /^[a-z][a-z0-9-]*$/u },
  round: { key: 'Round', shape: /^[1-9][0-9]{0,5}$/u },
  task: { key: 'Task', shape: /^[A-Z]{1,10}-[0-9]+-[0-9]+$/u },
};
const MODEL_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,99}$/u;

/** The main working tree of the repository that `root` belongs to, also when `root` is a linked worktree. */
export function mainWorkingTree(root) {
  let listing;
  try {
    listing = execFileSync('git', ['-C', root, 'worktree', 'list', '--porcelain'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return root;
  }
  const first = listing.split('\n').find((line) => line.startsWith('worktree '));
  return first ? first.slice('worktree '.length) : root;
}

/** Claude Code's project directory of `workingTree`: every character other than an ASCII letter or digit becomes "-". */
export function defaultTranscriptsDirectory(workingTree, home = homedir()) {
  return join(home, '.claude', 'projects', workingTree.replace(/[^A-Za-z0-9]/gu, '-'));
}

function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return undefined;
  }
}

function* jsonLines(path) {
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return;
  }
  for (const line of text.split('\n')) {
    if (line.trim().length === 0) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue; // a partial line of a transcript still being written
    }
    if (isObject(entry)) yield entry;
  }
}

function promptText(entry) {
  const content = entry.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.filter((block) => block?.type === 'text' && typeof block.text === 'string').map((block) => block.text).join('\n');
  return '';
}

/** The leading `Key: value` lines of a prompt, first occurrence of each key. */
function headerOf(prompt) {
  const header = new Map();
  for (const line of prompt.split('\n')) {
    if (!HEADER_LINE.test(line)) break;
    const separator = line.indexOf(':');
    const key = line.slice(0, separator);
    if (!header.has(key)) header.set(key, line.slice(separator + 1).trim());
  }
  return header;
}

function count(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function isoTimestamp(value) {
  if (typeof value !== 'string') return undefined;
  const time = Date.parse(value);
  return Number.isNaN(time) ? undefined : time;
}

function emptyTotals() {
  return { runs: 0, durationMs: 0, turns: 0, outputTokens: 0, inputTokens: { uncached: 0, cacheCreation: 0, cacheRead: 0 } };
}

function addRun(totals, record) {
  totals.runs += 1;
  totals.durationMs += record.durationMs ?? 0;
  totals.turns += record.turns;
  totals.outputTokens += record.outputTokens;
  totals.inputTokens.uncached += record.inputTokens.uncached;
  totals.inputTokens.cacheCreation += record.inputTokens.cacheCreation;
  totals.inputTokens.cacheRead += record.inputTokens.cacheRead;
}

/** The record of one transcript, or undefined when it is not a run the dispatcher started in `repository`. */
export function runRecord(transcriptPath, metaPath, agentId, repository) {
  const meta = readJson(metaPath);
  if (!isObject(meta) || !DISPATCHED_AGENTS.includes(meta.agentType)) return undefined;

  let header;
  let first;
  let last;
  let model = null;
  const turns = new Map();
  for (const entry of jsonLines(transcriptPath)) {
    if (header === undefined && entry.type === 'user') {
      header = headerOf(promptText(entry));
      if (header.get('Repository') !== repository) return undefined;
    }
    const time = isoTimestamp(entry.timestamp);
    if (time !== undefined) {
      first ??= time;
      last = time;
    }
    const message = entry.message;
    if (entry.type !== 'assistant' || !isObject(message) || typeof message.id !== 'string' || message.model === SYNTHETIC_MODEL) continue;
    if (turns.has(message.id)) continue; // Claude Code writes one entry per content block, each repeating the usage
    const usage = isObject(message.usage) ? message.usage : {};
    turns.set(message.id, {
      uncached: count(usage.input_tokens), cacheCreation: count(usage.cache_creation_input_tokens), cacheRead: count(usage.cache_read_input_tokens),
      output: count(usage.output_tokens),
    });
    if (model === null && typeof message.model === 'string' && MODEL_SHAPE.test(message.model)) model = message.model;
  }
  if (header === undefined) return undefined;

  const value = (name) => {
    const { key, shape } = HEADER_VALUES[name];
    const raw = header.get(key);
    return raw !== undefined && shape.test(raw) ? raw : null;
  };
  const round = value('round');
  const inputTokens = { uncached: 0, cacheCreation: 0, cacheRead: 0 };
  let outputTokens = 0;
  for (const turn of turns.values()) {
    inputTokens.uncached += turn.uncached;
    inputTokens.cacheCreation += turn.cacheCreation;
    inputTokens.cacheRead += turn.cacheRead;
    outputTokens += turn.output;
  }
  return {
    agentId,
    workItemId: value('workItemId'),
    task: value('task'),
    stage: value('stage'),
    round: round === null ? null : Number(round),
    agent: meta.agentType,
    model,
    startedAt: first === undefined ? null : new Date(first).toISOString(),
    endedAt: last === undefined ? null : new Date(last).toISOString(),
    durationMs: first === undefined ? null : last - first,
    finished: meta.finished === true,
    turns: turns.size,
    outputTokens,
    inputTokens,
  };
}

function directories(path) {
  try {
    return readdirSync(path, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  } catch {
    return [];
  }
}

function files(path) {
  try {
    return readdirSync(path, { withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => entry.name).sort();
  } catch {
    return [];
  }
}

/** Every run record under `transcripts` for `repository` (a main working tree), ordered by start time. */
export function runRecords(transcripts, repository) {
  const records = [];
  for (const session of directories(transcripts)) {
    const subagents = join(transcripts, session, 'subagents');
    for (const name of files(subagents)) {
      const match = /^agent-([A-Za-z0-9_-]+)\.jsonl$/u.exec(name);
      if (!match) continue;
      const record = runRecord(join(subagents, name), join(subagents, `agent-${match[1]}.meta.json`), match[1], repository);
      if (record) records.push(record);
    }
  }
  return records.sort((a, b) => (a.startedAt ?? '').localeCompare(b.startedAt ?? '') || a.agentId.localeCompare(b.agentId));
}

/** The tier of each work item's last `planning` event that names one, from the event log at `eventLog`. */
export function planningTiers(eventLog) {
  const tiers = new Map();
  for (const event of jsonLines(eventLog)) {
    if (event.type === 'planning' && typeof event.workItemId === 'string' && typeof event.tier === 'string') tiers.set(event.workItemId, event.tier);
  }
  return tiers;
}

/** The usage report: the runs, and their sums per agent, stage and work item (with its planning tier). */
export function usageReport(repository, records, tiers) {
  const byAgent = {};
  const byStage = {};
  const byWorkItem = {};
  for (const record of records) {
    addRun(byAgent[record.agent] ??= emptyTotals(), record);
    if (record.stage !== null) addRun(byStage[record.stage] ??= emptyTotals(), record);
    if (record.workItemId !== null) addRun(byWorkItem[record.workItemId] ??= emptyTotals(), record);
  }
  for (const [id, totals] of Object.entries(byWorkItem)) totals.tier = tiers.get(id) ?? null;
  return { repository, runs: records, byAgent, byStage, byWorkItem };
}

export function isDirectory(path) {
  try {
    return existsSync(path) && statSync(path).isDirectory();
  } catch {
    return false;
  }
}
