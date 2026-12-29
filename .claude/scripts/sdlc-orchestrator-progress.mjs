// The report of the state script's `progress` command (WI-0349): agent runs, re-reviews, stages and dispatcher
// intervals that produced no progress, and the state of the main checkout that holds integrations. Its usage and the
// definition of each finding are in the header of sdlc-orchestrator-state.mjs and in SKILL.md.
//
// It only reads: the event log, the claims, the locks and committed Git objects, and the state of the main checkout.
// It writes no file, logs no event and takes no optional Git lock, so it never refreshes an index. Stages and stale
// locks are the dispatch classification's own; the script holds no rule for them.
//
// The commits of a work item are those reachable from its context branch, its planning branch `<ID>-planning` or the
// primary branch whose subject starts with `<ID>:`, and the merge commits on the first-parent history of the primary
// branch that bring such commits in. They are dated by author date, which a rebase keeps.

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import YAML from 'yaml';
import { classifyRepository } from './sdlc-dispatch-preview.mjs';
import { defaultPrimaryBranch, git, mainCheckout, mainCheckoutFindings, sessionConfiguration, stateDirectory } from './sdlc-orchestrator-lib.mjs';

export const PROGRESS_SCHEMA = 'https://schemas.handschuh.dev/sdlc/orchestrator-progress/v1';
export const DEFAULT_THRESHOLDS = Object.freeze({ repeat: 2, stageAgeMinutes: 1440, eventGapMinutes: 3 });
const WORK_ITEMS = '.docs/work-items';
const WORK_ITEM_ID = /^[A-Z]{1,10}-[0-9]+$/u;
const COMMIT_SUBJECT = /^([A-Z]{1,10}-[0-9]+):/u;
const TASK_FILE = /\.(?:ya?ml|json)$/u;
const RUN_ENDS = new Set(['release', 'release-ended', 'agent-finished']);
const UNKNOWN = 'unknown';
const STATUS_LINES = 10;
const MAX_BUFFER = 1024 * 1024 * 1024;

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
/** The time of an event in milliseconds, or NaN for an event that records none. */
const timeOf = (event) => (typeof event?.at === 'string' ? Date.parse(event.at) : Number.NaN);
const second = (milliseconds) => Math.floor(milliseconds / 1000);
const dated = (seconds) => new Date(seconds * 1000).toISOString();
const byWorkItem = (left, right) => left.localeCompare(right, 'en', { numeric: true });

function run(checkout, args) {
  const output = git(checkout, args);
  if (output === undefined) throw new Error(`git ${args.join(' ')} failed in ${checkout}`);
  return output;
}

/** The events of the log in file order. A missing log holds none, and a line that is not a JSON object is passed over. */
function readEvents(root) {
  let text;
  try {
    text = readFileSync(join(stateDirectory(root), 'events.jsonl'), 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
  return text.split('\n').flatMap((line) => {
    try {
      const event = JSON.parse(line);
      return isObject(event) ? [event] : [];
    } catch {
      return [];
    }
  });
}

/** The text of each `<revision>:<path>` name, read with one `git cat-file --batch`; a name that does not exist is absent. */
function readBlobs(checkout, names) {
  const texts = new Map();
  if (names.length === 0) return texts;
  const output = execFileSync('git', ['-C', checkout, 'cat-file', '--batch'], { input: `${names.join('\n')}\n`, stdio: ['pipe', 'pipe', 'ignore'], maxBuffer: MAX_BUFFER });
  let offset = 0;
  for (const name of names) {
    const end = output.indexOf(0x0a, offset);
    if (end < 0) break;
    const header = /^[0-9a-f]+ ([a-z]+) ([0-9]+)$/u.exec(output.toString('utf8', offset, end));
    offset = end + 1;
    if (!header) continue;
    const size = Number(header[2]);
    if (header[1] === 'blob') texts.set(name, output.toString('utf8', offset, offset + size));
    offset += size + 1;
  }
  return texts;
}

/** The existing context and planning branches of each work item of `ids`, as full ref names. */
function workItemBranches(checkout, primary, ids) {
  const refs = new Set(run(checkout, ['for-each-ref', '--format=%(refname)', 'refs/heads']).split('\n').filter(Boolean));
  const name = (id) => `refs/heads/${primary}:${WORK_ITEMS}/${id}/work-item.json`;
  const records = readBlobs(checkout, ids.map(name));
  return new Map(ids.map((id) => {
    let context;
    try {
      context = JSON.parse(records.get(name(id)) ?? 'null')?.context?.branch?.name;
    } catch {
      context = undefined;
    }
    const branches = [typeof context === 'string' ? `refs/heads/${context}` : undefined, `refs/heads/${id}-planning`];
    return [id, branches.filter((ref) => ref !== undefined && refs.has(ref))];
  }));
}

/**
 * The commits of each work item of `branches` (work item to its branch refs), newest author date last:
 * work item to `[{ commit, at }]`, `at` in seconds.
 */
function workItemCommits(checkout, primary, branches) {
  const tips = [...new Set([...branches.values()].flat())];
  const commits = new Map();
  for (const line of run(checkout, ['log', '--format=%H%x09%P%x09%at%x09%s', `refs/heads/${primary}`, ...tips, '--']).split('\n')) {
    if (!line) continue;
    const [commit, parents, at, ...subject] = line.split('\t');
    commits.set(commit, { commit, parents: parents.split(' ').filter(Boolean), at: Number(at), id: COMMIT_SUBJECT.exec(subject.join('\t'))?.[1] });
  }
  const tipOf = (ref) => run(checkout, ['rev-parse', '--verify', `${ref}^{commit}`]).trim();
  /** The commits reachable from `from` that `seen` does not hold yet; adds them to `seen`. */
  const walk = (from, seen, excluded) => {
    const found = [];
    const stack = [from];
    while (stack.length > 0) {
      const next = commits.get(stack.pop());
      if (next === undefined || seen.has(next.commit) || excluded?.has(next.commit)) continue;
      seen.add(next.commit);
      found.push(next);
      stack.push(...next.parents);
    }
    return found;
  };

  const own = new Map([...branches.keys()].map((id) => [id, new Map()]));
  const add = (id, entry) => own.get(id)?.set(entry.commit, entry);
  const primaryTip = tipOf(`refs/heads/${primary}`);

  // The primary branch, walked one first-parent step at a time from the oldest: what a step newly reaches is what that
  // commit brought in.
  const chain = [];
  for (let next = commits.get(primaryTip); next !== undefined; next = commits.get(next.parents[0])) chain.push(next);
  const onPrimary = new Set();
  for (const step of chain.reverse()) {
    const brought = walk(step.commit, onPrimary);
    for (const entry of brought) add(entry.id, entry);
    if (step.parents.length < 2) continue;
    for (const entry of brought) if (entry !== step) add(entry.id, step);
  }

  for (const [id, refs] of branches) {
    for (const ref of refs) {
      for (const entry of walk(tipOf(ref), new Set(), onPrimary)) if (entry.id === id) add(id, entry);
    }
  }
  return new Map([...own].map(([id, entries]) => [id, [...entries.values()].sort((left, right) => left.at - right.at)]));
}

/** The runs of each work item: a claim with the next release of that work item. A claim without one is not a run. */
function runsByWorkItem(events) {
  const open = new Map();
  const runs = new Map();
  for (const event of events) {
    const id = event.workItemId;
    if (typeof id !== 'string' || !WORK_ITEM_ID.test(id) || Number.isNaN(timeOf(event))) continue;
    if (event.type === 'claim') open.set(id, event);
    if (event.type !== 'release' && event.type !== 'release-ended') continue;
    const claim = open.get(id);
    if (claim === undefined) continue;
    open.delete(id);
    if (!runs.has(id)) runs.set(id, []);
    runs.get(id).push({ agent: String(claim.agent ?? UNKNOWN), stage: String(claim.stage ?? UNKNOWN), claimedAt: claim.at, releasedAt: event.at });
  }
  return runs;
}

function runsWithoutProgress(id, runs, commits, repeat) {
  const findings = [];
  let streak = [];
  const end = () => {
    if (streak.length >= repeat) {
      const [{ agent, stage }] = streak;
      findings.push({
        kind: 'runs-without-progress', workItemId: id, agent, stage,
        runs: streak.map(({ claimedAt, releasedAt }) => ({ claimedAt, releasedAt })), threshold: repeat,
      });
    }
    streak = [];
  };
  for (const entry of runs) {
    const from = second(Date.parse(entry.claimedAt));
    const to = second(Date.parse(entry.releasedAt));
    if (commits.some(({ at }) => at >= from && at <= to)) {
      end();
      continue;
    }
    if (streak.length > 0 && (streak[0].agent !== entry.agent || streak[0].stage !== entry.stage)) end();
    streak.push(entry);
  }
  end();
  return findings;
}

// A record is parsed only when it can be a review task: most changed task records are not, and parsing is the costly part.
const REVIEW_TYPE = /taskType["']?\s*:\s*["']?review\b/u;

/** `task` of a task record's text when it is a review task, else undefined. */
function reviewTask(text) {
  if (text === undefined || !REVIEW_TYPE.test(text)) return undefined;
  try {
    const record = YAML.parse(text);
    return record?.taskType === 'review' && isObject(record.task) ? record.task : undefined;
  } catch {
    return undefined;
  }
}

const findingsOf = (result) => (Array.isArray(result?.findings) ? result.findings : []);

/** Whether `result` holds a finding that `previous` did not: by its id, or whole when it has none. */
function addsFinding(previous, result) {
  const before = findingsOf(previous);
  return findingsOf(result).some((finding) => !before.some((earlier) => (finding?.id === undefined ? isDeepStrictEqual(finding, earlier) : finding.id === earlier?.id)));
}

/**
 * The review commits of each work item of `ids`, oldest author date first: the commits reachable from the primary branch
 * or a context branch of one of them that change `task.result` of a review task record of the work item, as
 * `{ commit, at, addedFinding }`. A merge is no review commit.
 */
function reviewCommits(checkout, primary, ids, branches) {
  const commits = new Map(ids.map((id) => [id, []]));
  if (ids.length === 0) return commits;
  const log = run(checkout, [
    '-c', 'core.quotepath=off', 'log', '--full-history', '--no-merges', '--topo-order', '--reverse', '--no-renames', '--name-only', '--format=%x01%H%x09%at',
    `refs/heads/${primary}`, ...new Set(ids.flatMap((id) => branches.get(id))), '--', ...ids.map((id) => `${WORK_ITEMS}/${id}/steps`),
  ]);
  const changes = log.split('\x01').filter(Boolean).map((block) => {
    const [header, ...paths] = block.split('\n').filter(Boolean);
    const [commit, at] = header.split('\t');
    return { commit, at: Number(at), paths: paths.filter((path) => TASK_FILE.test(path)) };
  });
  const texts = readBlobs(checkout, changes.flatMap(({ commit, paths }) => paths.flatMap((path) => [`${commit}:${path}`, `${commit}^:${path}`])));
  for (const { commit, at, paths } of changes) {
    const added = new Map();
    for (const path of paths) {
      const id = path.slice(WORK_ITEMS.length + 1).split('/')[0];
      const task = reviewTask(texts.get(`${commit}:${path}`));
      const previous = reviewTask(texts.get(`${commit}^:${path}`));
      if (task === undefined && previous === undefined) continue;
      if (isDeepStrictEqual(previous?.result ?? null, task?.result ?? null)) continue;
      added.set(id, added.get(id) === true || addsFinding(previous?.result, task?.result));
    }
    for (const [id, addedFinding] of added) commits.get(id)?.push({ commit, at, addedFinding });
  }
  for (const list of commits.values()) list.sort((left, right) => left.at - right.at);
  return commits;
}

function repeatedReReviews(id, times, commits, repeat) {
  // The last review commit is the newest one with no re-review event between the review commit before it and itself.
  let last = -1;
  commits.forEach((commit, index) => {
    const previous = commits[index - 1];
    if (previous === undefined || !times.some((time) => second(time) > previous.at && second(time) <= commit.at)) last = index;
  });
  if (last < 0) return [];
  const since = times.filter((time) => second(time) > commits[last].at);
  if (since.length < repeat) return [];
  const followed = commits.slice(last + 1);
  return [{
    kind: 'repeated-rereviews', workItemId: id, rereviews: since.length, reviews: followed.length,
    reviewsWithFindings: followed.filter((commit) => commit.addedFinding).length,
    events: since.map((time) => new Date(time).toISOString()),
    lastReview: { commit: commits[last].commit, authoredAt: dated(commits[last].at) },
    commits: followed.map(({ commit, at, addedFinding }) => ({ commit, authoredAt: dated(at), addedFinding })),
    threshold: repeat,
  }];
}

const eventEvidence = ({ type, at, workItemId }) => ({ type: String(type ?? UNKNOWN), at, ...(typeof workItemId === 'string' ? { workItemId } : {}) });

function stageAges(items, events, commits, minutes, now) {
  const limit = now - minutes * 60_000;
  const newest = new Map();
  for (const event of events) {
    const time = timeOf(event);
    if (typeof event.workItemId !== 'string' || Number.isNaN(time)) continue;
    if (!newest.has(event.workItemId) || time >= timeOf(newest.get(event.workItemId))) newest.set(event.workItemId, event);
  }
  return items.flatMap((item) => {
    const commit = commits.get(item.workItemId)?.at(-1);
    const event = newest.get(item.workItemId);
    // A work item without a commit of its own has no age to report.
    if (commit === undefined || commit.at * 1000 >= limit || (event !== undefined && timeOf(event) >= limit)) return [];
    return [{
      kind: 'stage-age', workItemId: item.workItemId, stage: item.stage,
      commit: { commit: commit.commit, authoredAt: dated(commit.at) },
      event: event === undefined ? null : eventEvidence(event),
      stageEnteredAt: UNKNOWN, threshold: minutes,
    }];
  });
}

function eventGaps(events, minutes) {
  const timed = events.filter((event) => !Number.isNaN(timeOf(event)));
  return timed.slice(1).flatMap((after, index) => {
    const before = timed[index];
    const length = timeOf(after) - timeOf(before);
    const ended = RUN_ENDS.has(before.type);
    if (length <= minutes * 60_000 || !(ended || RUN_ENDS.has(after.type))) return [];
    return [{
      kind: 'event-gap', before: eventEvidence(before), after: eventEvidence(after), intervalSeconds: Math.round(length / 1000),
      agentEndedAt: ended ? before.at : UNKNOWN, startAvailable: UNKNOWN, threshold: minutes,
    }];
  });
}

function mainCheckoutState(checkout, primary, attention) {
  const finding = (problem, evidence) => ({ kind: 'main-checkout', problem, ...evidence, threshold: null });
  const findings = [];
  const branch = mainCheckoutFindings(checkout, primary).failed.find((check) => check.check === 'branch');
  if (branch !== undefined) {
    if (branch.found === undefined) throw new Error(branch.message);
    findings.push(finding('branch', { checkout, primaryBranch: primary, branch: branch.found }));
  }
  const status = run(checkout, ['--no-optional-locks', 'status', '--porcelain', '--untracked-files=no']).split('\n').filter(Boolean);
  if (status.length > 0) findings.push(finding('modified-files', { checkout, status: status.slice(0, STATUS_LINES) }));
  for (const { kind, lock, owner, target, workItemId } of attention) {
    if (kind !== 'stale-lock') continue;
    findings.push(finding('stale-lock', { lock, owner, ...(target !== undefined ? { target } : {}), ...(workItemId !== undefined ? { workItemId } : {}) }));
  }
  return findings;
}

/**
 * The report for the repository of `root` (its main checkout or a linked worktree): `{ schema, thresholds,
 * workItemId, findings }`. With `workItemId` it holds only that work item's `runs-without-progress`,
 * `repeated-rereviews` and `stage-age` findings; throws when the primary branch has no record of that work item.
 */
export function progressReport(root, { workItemId = null, thresholds = DEFAULT_THRESHOLDS, now = Date.now() } = {}) {
  const checkout = mainCheckout(root);
  if (checkout === undefined) throw new Error(`the main checkout of ${root} cannot be found`);
  const primary = defaultPrimaryBranch(checkout);
  if (workItemId !== null && !['work-item.json', 'work-item-request.md'].some((record) => git(checkout, ['cat-file', '-e', `refs/heads/${primary}:${WORK_ITEMS}/${workItemId}/${record}`]) !== undefined)) {
    throw new Error(`${workItemId} names no work item of the primary branch ${primary}`);
  }
  const wanted = (id) => workItemId === null || id === workItemId;
  const events = readEvents(checkout);
  const runs = runsByWorkItem(events);
  const reReviews = new Map();
  for (const event of events) {
    if (event.type !== 'rereview' || typeof event.workItemId !== 'string' || !WORK_ITEM_ID.test(event.workItemId) || Number.isNaN(timeOf(event))) continue;
    if (!reReviews.has(event.workItemId)) reReviews.set(event.workItemId, []);
    reReviews.get(event.workItemId).push(timeOf(event));
  }
  // The classification is judged on the main checkout, because the steward lock's owner record names it.
  const report = classifyRepository(checkout, { config: sessionConfiguration(checkout).config });
  const open = report.items.filter((item) => item.stage !== 'other' && wanted(item.workItemId));
  const ids = [...new Set([...runs.keys(), ...reReviews.keys(), ...open.map((item) => item.workItemId)])].filter(wanted).sort(byWorkItem);
  const branches = workItemBranches(checkout, primary, ids);
  const commits = workItemCommits(checkout, primary, branches);

  // Fewer events than the threshold in all can never cross it, so those work items' histories are not read.
  const reReviewed = ids.filter((id) => (reReviews.get(id)?.length ?? 0) >= thresholds.repeat);
  const reviews = reviewCommits(checkout, primary, reReviewed, branches);

  const findings = [
    ...ids.flatMap((id) => runsWithoutProgress(id, runs.get(id) ?? [], commits.get(id), thresholds.repeat)),
    ...reReviewed.flatMap((id) => repeatedReReviews(id, reReviews.get(id), reviews.get(id), thresholds.repeat)),
    ...stageAges([...open].sort((left, right) => byWorkItem(left.workItemId, right.workItemId)), events, commits, thresholds.stageAgeMinutes, now),
    ...(workItemId === null ? [...eventGaps(events, thresholds.eventGapMinutes), ...mainCheckoutState(checkout, primary, report.attention)] : []),
  ];
  return { schema: PROGRESS_SCHEMA, thresholds: { ...thresholds }, workItemId, findings };
}

const short = (commit) => commit.slice(0, 12);
const eventText = ({ type, at, workItemId }) => `${type}${workItemId === undefined ? '' : ` of ${workItemId}`} at ${at}`;

function findingLines(finding) {
  const { kind, workItemId, threshold } = finding;
  if (kind === 'runs-without-progress') {
    return [
      `${kind} ${workItemId}: ${finding.runs.length} consecutive runs of ${finding.agent} (${finding.stage}) without a commit; threshold ${threshold} runs`,
      ...finding.runs.map((entry) => `  claimed ${entry.claimedAt}, released ${entry.releasedAt}`),
    ];
  }
  if (kind === 'repeated-rereviews') {
    return [
      `${kind} ${workItemId}: ${finding.rereviews} re-review events since review commit ${short(finding.lastReview.commit)} (${finding.lastReview.authoredAt}), ${finding.reviews} reviews followed, ${finding.reviewsWithFindings} recorded a finding; threshold ${threshold} events`,
      ...finding.events.map((at) => `  rereview event at ${at}`),
      ...finding.commits.map((entry) => `  review commit ${short(entry.commit)} (${entry.authoredAt}) ${entry.addedFinding ? 'recorded a finding' : 'recorded no finding'}`),
    ];
  }
  if (kind === 'stage-age') {
    return [
      `${kind} ${workItemId}: in stage ${finding.stage} with no commit or event within the threshold of ${threshold} minutes; stage entered at: ${finding.stageEnteredAt}`,
      `  newest commit ${short(finding.commit.commit)} (${finding.commit.authoredAt})`,
      `  newest event: ${finding.event === null ? 'none' : eventText(finding.event)}`,
    ];
  }
  if (kind === 'event-gap') {
    return [
      `${kind}: ${finding.intervalSeconds} seconds without an event; threshold ${threshold} minutes`,
      `  from ${eventText(finding.before)}`,
      `  to ${eventText(finding.after)}`,
      `  agent ended at: ${finding.agentEndedAt}; start entry available: ${finding.startAvailable}`,
    ];
  }
  if (finding.problem === 'branch') {
    const has = finding.branch === null ? 'has a detached HEAD' : `has ${finding.branch} checked out`;
    return [`${kind}: the main checkout ${finding.checkout} ${has}, not ${finding.primaryBranch}`];
  }
  if (finding.problem === 'modified-files') {
    return [`${kind}: the main checkout ${finding.checkout} has modified tracked files`, ...finding.status.map((line) => `  ${line}`)];
  }
  const of = workItemId !== undefined ? ` of ${workItemId}` : finding.target !== undefined ? ` for merge target ${finding.target}` : '';
  return [`${kind}: the holder of the ${finding.lock} lock${of} is gone`, `  owner ${JSON.stringify(finding.owner)}`];
}

/** The report as text: the thresholds used, each finding with its evidence, and their number. */
export function progressText({ thresholds, workItemId, findings }) {
  return [
    `Thresholds: --repeat ${thresholds.repeat}, --stage-age ${thresholds.stageAgeMinutes} minutes, --event-gap ${thresholds.eventGapMinutes} minutes`,
    ...(workItemId === null ? [] : [`Work item: ${workItemId}`]),
    ...findings.flatMap(findingLines),
    findings.length === 0 ? 'No findings.' : `${findings.length} ${findings.length === 1 ? 'finding' : 'findings'}.`,
  ].join('\n');
}
