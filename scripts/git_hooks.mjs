#!/usr/bin/env node

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';

export const ALL_GIT_HOOKS = [
  'applypatch-msg',
  'pre-applypatch',
  'post-applypatch',
  'pre-commit',
  'pre-merge-commit',
  'prepare-commit-msg',
  'commit-msg',
  'post-commit',
  'pre-rebase',
  'post-checkout',
  'post-merge',
  'pre-push',
  'pre-receive',
  'update',
  'proc-receive',
  'post-receive',
  'post-update',
  'reference-transaction',
  'push-to-checkout',
  'pre-auto-gc',
  'post-rewrite',
  'sendemail-validate',
  'fsmonitor-watchman',
  'p4-changelist',
  'p4-prepare-changelist',
  'p4-post-changelist',
  'p4-pre-submit',
  'post-index-change',
];

/**
 * WI-0088: the hooks whose handler does work. Only their installed wrappers start the dispatcher;
 * the wrappers of the other hooks in ALL_GIT_HOOKS read their stdin and start no Node process.
 */
export const DISPATCHING_GIT_HOOKS = ['pre-commit', 'post-merge', 'pre-push'];

/**
 * WI-0285: the hooks that scripts/install.mjs installs in a repository other than the sdlc repository, each calling
 * `${SDLC_HOME:-$HOME/.sdlc}/bin/sdlc.mjs hook <name>`, and that `sdlc hook <name>` answers. pre-commit, pre-push and
 * post-merge are the hooks whose handler checks something; post-checkout has the binding-change notice.
 */
export const SHIM_GIT_HOOKS = ['pre-commit', 'pre-push', 'post-merge', 'post-checkout'];

const WORK_ITEM_PATH = /^\.docs\/work-items\/([A-Z]{1,10}-[0-9]+)(?:\/|$)/u;
const PLANNING_BRANCH = /^([A-Z]{1,10}-[0-9]+)-planning$/u;
const TASK_RECORD_PATH = /^\.docs\/work-items\/[A-Z]{1,10}-[0-9]+\/steps\/[^/]+\.(?:ya?ml|json)$/u;
const WORK_ITEM_RECORD_PATH = /^\.docs\/work-items\/[A-Z]{1,10}-[0-9]+\/work-item\.json$/u;
// The request-document rule of parseRequestDocument in src/core/work-item-request.ts, reduced to "has a title":
// a level-one heading, or a closed front-matter block with a `title` key. Keep the two in step; the CLI checks
// the full front-matter rule (priority values, exactly two keys, valid YAML), and this hook imports no package.
const REQUEST_DOCUMENT_TITLE = /^#\s+(.+?)\s*$/u;
const FRONT_MATTER_DELIMITER = '---';
const FRONT_MATTER_TITLE = /^title:[ \t]*\S/u;
// WI-0267: the decision of a request's front-matter `acceptance` mapping (WI-0265, parseRequestDocument in
// src/core/work-item-request.ts), reduced to "records `decision: rejected`": an indented `decision` line under a top-level
// `acceptance:` key. Keep the two in step; the CLI checks the full rule, and this hook imports no package.
const ACCEPTANCE_KEY = /^acceptance:[ \t]*(?:#.*)?$/u;
const REJECTED_DECISION = /^[ \t]+decision:[ \t]*(?:"rejected"|'rejected'|rejected)[ \t]*(?:#.*)?$/u;
const SEMVER_TAG = /^\d+\.\d+\.\d+$/u;
// WI-0387: a plain 0.Y.Z version, without leading zeros or a suffix, so that its numbers can be compared.
const ZERO_MAJOR_VERSION = /^0\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u;
// The `schema` of an sdlc configuration layer (SDLC_CONFIG_SCHEMA in src/core/configuration.ts).
const SDLC_CONFIG_SCHEMA = 'https://schemas.handschuh.dev/sdlc/config/v1';
const ZERO_SHA = '0'.repeat(40);
// WI-0263: the repository guidelines file, which pre-commit validates when it is staged (src/core/repository-guidelines.ts).
const GUIDELINES_PATH = '.docs/repository-guidelines.md';
const GUIDELINES_CLOSING = 'Repository guidelines validation failed. Commit blocked.';
// WI-0285: the binding file whose change post-merge and post-checkout report (schema sdlc-binding/v1; only `sdlc.id`, or the checkout form, is read).
const BINDING_FILE = '.sdlc/binding.json';

/** The sdlc notice in the repository root, its marker line and its template (src/core/repository-notice.ts holds the same for the CLI). */
export const NOTICE_PATH = 'SDLC-NOTICE.md';
export const NOTICE_MARKER = '<!-- SDLC-REPOSITORY-NOTICE v1: written and refreshed by `sdlc bind`; do not edit it, a bind replaces it. -->';
const NOTICE_TEMPLATE = resolve(import.meta.dirname, 'notice-template.md');

/** What keeps Git from showing or exporting the notice, as `{ problem, fix }`, or null: an ignore rule of any source, or the export-ignore attribute. */
export function noticeHiddenBy(root) {
  const run = (args) => spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  if (run(['check-ignore', '--no-index', '--quiet', '--', NOTICE_PATH]).status === 0) {
    const rule = (run(['check-ignore', '--no-index', '--verbose', '--', NOTICE_PATH]).stdout ?? '').split('\t')[0];
    return { problem: `${NOTICE_PATH} is ignored by the Git ignore rule ${rule}`, fix: `remove that rule, or add the line !/${NOTICE_PATH} after it` };
  }
  if (/: export-ignore: set$/u.test((run(['check-attr', 'export-ignore', '--', NOTICE_PATH]).stdout ?? '').trim())) {
    return { problem: `${NOTICE_PATH} has the Git attribute export-ignore, so an archive of the repository would lack it`, fix: `remove the attribute, or add the line /${NOTICE_PATH} -export-ignore after it in .gitattributes` };
  }
  return null;
}

/** A command that writes the notice of this installation into the root `root`; `cat`, because `cp` would copy the read-only mode of a bundle's files. */
export function noticeCopyCommand(root) {
  const word = (path) => `'${path.replaceAll("'", "'\\''")}'`;
  return `cat ${word(NOTICE_TEMPLATE)} > ${word(resolve(root, NOTICE_PATH))}`;
}

/**
 * The findings about the sdlc notice. In a repository bound to the bundle this script belongs to, the tree being committed must hold the
 * notice of that bundle in its root. In any other repository that holds the binding or the legacy pin, a commit may not remove the notice
 * HEAD holds, move it, or change it to anything but the notice of this installation. In both, a commit that stages a .gitignore or
 * .gitattributes may not hide it. `sdlc doctor` covers what no commit shows: the other ignore sources and the index flags.
 */
function noticeFindings(root, entries) {
  if (!existsSync(NOTICE_TEMPLATE)) return [];
  const template = readFileSync(NOTICE_TEMPLATE, 'utf8');
  const binding = objectText(root, `:${BINDING_FILE}`);
  let bound = false;
  try {
    bound = JSON.parse(binding ?? 'null')?.sdlc?.id === basename(resolve(import.meta.dirname, '..'));
  } catch {
    // An unreadable binding is reported elsewhere.
  }
  const before = objectText(root, `HEAD:${NOTICE_PATH}`);
  const held = before !== undefined && before.split('\n').includes(NOTICE_MARKER) && (binding !== undefined || objectText(root, ':.sdlc/version.json') !== undefined);
  if (!bound && !held) return [];
  const staged = objectText(root, `:${NOTICE_PATH}`);
  const fix = `run ${noticeCopyCommand(root)} and git add -- ${NOTICE_PATH}, and commit again.`;
  if (staged === undefined) return [finding(`${NOTICE_PATH} must be committed in the repository root of a repository that uses sdlc, but the tree being committed lacks it. Commit blocked.`, fix)];
  if (staged !== template && (bound || staged !== before)) return [finding(`${NOTICE_PATH} in the tree being committed is not the sdlc notice as sdlc wrote it. Commit blocked.`, fix)];
  if (!entries.some((entry) => entry.paths.some((path) => ['.gitignore', '.gitattributes'].includes(basename(path))))) return [];
  const hidden = noticeHiddenBy(root);
  return hidden === null ? [] : [finding(`${hidden.problem}. Commit blocked.`, `${hidden.fix}, stage the change, and commit again.`)];
}

function git(repositoryRoot, args) {
  return execFileSync('git', ['-C', repositoryRoot, ...args], { encoding: 'utf8' }).trim();
}

function repositoryRoot() {
  return git(process.cwd(), ['rev-parse', '--show-toplevel']);
}

/**
 * WI-0242: the output contract of every handler. A handler that succeeds prints nothing except a notice of
 * HOOK_NOTICES. A handler that fails prints its findings first, one per problem, each carrying `Remediation:` and the
 * action that makes the hook pass, then only the closing line of each failed check and the notices that apply.
 *
 * HOOK_NOTICES is the one list of the notices a hook may print. Each entry names its hook, says when it is printed,
 * and gives its text, a function of the value it names. A new notice is added here and to the list in SKILL.md
 * section 7, together; nothing else in this module prints on a success path.
 */
export const HOOK_NOTICES = Object.freeze([
  Object.freeze({
    id: 'post-merge-reminder',
    hook: 'post-merge',
    when: 'after every merge',
    text: (branch) => `Post-merge reminder for ${branch}: verify completed work items, calculate the required SemVer impact, create the annotated release tag only on main/master, and push the primary branch and tag when a remote exists.`,
  }),
  Object.freeze({
    id: 'tree-schemas',
    hook: 'pre-commit',
    when: 'when staged work items are validated with the schemas of the tree being committed because they differ from the main checkout\'s (WI-0187); after the findings of a refused commit',
    text: (schemasDirectory) => `Validating staged work items with the schemas of the tree being committed (schemas/ in the index), not with the main checkout's schemas in ${schemasDirectory}, because they differ.`,
  }),
  Object.freeze({
    id: 'release-policy-disabled',
    hook: 'pre-push',
    when: 'on a push from main or master in a clone with sdlc.releasePolicy false (WI-0146)',
    text: () => 'sdlc.releasePolicy is false in the local Git configuration of this clone; the primary-branch release checks are skipped.',
  }),
  Object.freeze({
    id: 'package-json-missing',
    hook: 'pre-push',
    when: 'on a push from main or master that needs the release version check in a repository without package.json (WI-0146); after the finding of a refused push',
    text: () => 'package.json does not exist in this repository; the primary-branch release version check is skipped.',
  }),
  Object.freeze({
    id: 'binding-change-merge',
    hook: 'post-merge',
    when: 'after a merge that changed .sdlc/binding.json between the commit before the merge (ORIG_HEAD) and the commit after it (WI-0285)',
    text: (before, after) => bindingChangeText(before, after),
  }),
  Object.freeze({
    id: 'binding-change-checkout',
    hook: 'post-checkout',
    when: 'after a checkout that changed .sdlc/binding.json between the previous and the new commit that Git passes to the hook (WI-0285)',
    text: (before, after) => bindingChangeText(before, after),
  }),
]);

/** What a commit's binding names as the notice words it: a bundle id, a checkout (WI-0367) `{ checkout }`, or null for no binding. */
function boundBundle(id) {
  if (id === null) return 'no bundle';
  if (typeof id === 'string') return `bundle ${id}`;
  return id.checkout === null ? 'its own checkout' : `the checkout ${id.checkout}`;
}

function bindingChangeText(before, after) {
  return `${BINDING_FILE} changed: this repository was bound to ${boundBundle(before)} and is now bound to ${boundBundle(after)}; its Git hooks now run ${after !== null && typeof after !== 'string' ? 'the checkout the binding names' : 'the bundle the binding pins'}.`;
}

/** Print the notice of HOOK_NOTICES with this id, the only way a handler prints on a success path. */
function printNotice(id, ...values) {
  const notice = HOOK_NOTICES.find((entry) => entry.id === id);
  if (!notice) throw new Error(`Unknown hook notice: ${id}`);
  process.stderr.write(`${notice.text(...values)}\n`);
}

/** One finding on one line: the problem, then `Remediation:` and the action that makes the hook pass. */
function finding(problem, remediation) {
  return `${problem} Remediation: ${remediation}`;
}

/** A finding taken from other output, verbatim, with the given remediation on a new line when it carries none. */
function withRemediation(text, remediation) {
  return /Remediation:\s*\S/u.test(text) ? text : `${text}\nRemediation: ${remediation}`;
}

/** Print findings, then closing lines, each ending with one newline; all hook output goes to stderr. */
function printLines(lines) {
  for (const line of lines) process.stderr.write(`${line.replace(/\s+$/u, '')}\n`);
}

function text(value) {
  return typeof value === 'string' ? value : value ? value.toString() : '';
}

/**
 * The findings of a failed `work-item validate --json` run. The report's findings are printed verbatim, in report
 * order; one without `Remediation:` gets its object's `remediation` entry when that object's `findings` and
 * `remediation` arrays have the same length, otherwise the general remediation. The stderr of a run whose report has
 * findings is one more finding. A run without such a report is one finding of its whole output, so the cause of the
 * block is never lost.
 */
function validationFindings(workItemId, result, cliPath) {
  const remediation = `fix the problem in the records under .docs/work-items/${workItemId}/ and stage the fix (or unstage them), check it with node ${cliPath} work-item validate --work-item ${workItemId}, and commit again; if the sdlc CLI itself failed to run, rebuild it with yarn build in the sdlc checkout first.`;
  const stderr = text(result.stderr).trim();
  const fromReport = reportFindings(text(result.stdout), remediation);
  if (fromReport) return stderr ? [...fromReport, withRemediation(stderr, remediation)] : fromReport;
  const raw = [text(result.stdout).trim(), stderr].filter(Boolean).join('\n');
  return [withRemediation(raw || `work-item validate --work-item ${workItemId} exited with status ${result.status ?? result.signal} and printed nothing.`, remediation)];
}

function reportFindings(stdout, remediation) {
  let report;
  try {
    report = JSON.parse(stdout);
  } catch {
    return null;
  }
  const findings = report?.findings;
  if (!Array.isArray(findings) || findings.length === 0 || !findings.every((entry) => typeof entry === 'string')) return null;
  const paired = [];
  for (const object of Array.isArray(report.objects) ? report.objects : []) {
    if (!Array.isArray(object?.findings)) continue;
    const remediations = Array.isArray(object.remediation) && object.remediation.length === object.findings.length ? object.remediation : [];
    object.findings.forEach((entry, index) => paired.push({ finding: entry, remediation: typeof remediations[index] === 'string' ? remediations[index].trim() : '' }));
  }
  const aligned = paired.length === findings.length && paired.every((entry, index) => entry.finding === findings[index]);
  return findings.map((entry, index) => withRemediation(entry, (aligned && paired[index].remediation) || remediation));
}

/**
 * The findings of a failed `hook precommit testCase` run: its `finding ...` lines, which carry their remediation,
 * without the per-marker listing; a finding line without one gets the general remediation on the same line. The
 * stderr of a run with finding lines is one more finding; a run without finding lines is one finding of its output.
 */
function traceFindings(result, cliPath) {
  const remediation = `fix the markers or task records named above and stage the fixes, check them with node ${cliPath} hook precommit testCase, and commit again.`;
  const stderr = text(result.stderr).trim();
  const lines = text(result.stdout).split('\n').filter((line) => line.startsWith('finding '));
  if (lines.length > 0) {
    const findings = lines.map((line) => (/Remediation:\s*\S/u.test(line) ? line : finding(line.trimEnd(), remediation)));
    return stderr ? [...findings, withRemediation(stderr, remediation)] : findings;
  }
  const raw = [text(result.stdout).trim(), stderr].filter(Boolean).join('\n');
  return [withRemediation(raw || `hook precommit testCase exited with status ${result.status ?? result.signal} and printed nothing.`, remediation)];
}

export function applypatchMsg() { return 0; }
export function preApplypatch() { return 0; }
export function postApplypatch() { return 0; }
export function postMerge() {
  const root = repositoryRoot();
  const branch = currentBranch(root);
  printNotice('post-merge-reminder', branch);
  // WI-0285: Git leaves the commit before the merge in ORIG_HEAD, also for a fast-forward.
  printBindingChange(root, 'binding-change-merge', 'ORIG_HEAD', 'HEAD');
  return 0;
}

/** The commit `revision` names, or null when it names none (the all-zero commit of a new worktree, a missing ORIG_HEAD). */
function commitOf(root, revision) {
  const result = spawnSync('git', ['-C', root, 'rev-parse', '--verify', '--quiet', `${revision}^{commit}`], { encoding: 'utf8' });
  return result.status === 0 ? result.stdout.trim() : null;
}

/** The `.sdlc/binding.json` of a commit: its text (null when the commit has none) and its bundle id or checkout, `(unreadable)` when it names neither. */
function bindingAt(root, commit) {
  const result = spawnSync('git', ['-C', root, 'cat-file', 'blob', `${commit}:${BINDING_FILE}`], { encoding: 'utf8' });
  if (result.status !== 0) return { text: null, id: null };
  let id = '(unreadable)';
  try {
    const sdlc = JSON.parse(result.stdout)?.sdlc;
    if (sdlc?.kind === 'checkout') id = { checkout: typeof sdlc.directory === 'string' ? sdlc.directory : null };
    else if (typeof sdlc?.id === 'string' && sdlc.id !== '') id = sdlc.id;
  } catch {
    // The binding is not JSON: the notice names it as unreadable.
  }
  return { text: result.stdout, id };
}

/** Print the binding-change notice `noticeId` when `.sdlc/binding.json` differs between the commits the two revisions name. */
function printBindingChange(root, noticeId, beforeRevision, afterRevision) {
  const before = commitOf(root, beforeRevision);
  const after = commitOf(root, afterRevision);
  if (before === null || after === null) return;
  const previous = bindingAt(root, before);
  const current = bindingAt(root, after);
  if (previous.text === current.text) return;
  printNotice(noticeId, previous.id, current.id);
}

export function postUpdate() { return 0; }
export function commitMsg() { return 0; }
export function postCommit() { return 0; }
export function preRebase() { return 0; }
/** WI-0285: Git passes the previous and the new commit and a flag that is 1 for a branch checkout. */
export function postCheckout(args = []) {
  const [previous, next] = args;
  if (previous && next) printBindingChange(repositoryRoot(), 'binding-change-checkout', previous, next);
  return 0;
}

/**
 * On an <ID>-planning branch, every staged path (both sides of a rename or copy) must lie inside
 * .docs/work-items/<ID>/. Returns the offending paths, or undefined when the branch is not a planning branch.
 */
export function planningBranchViolations(branch, entries) {
  const workItemId = PLANNING_BRANCH.exec(branch ?? '')?.[1];
  if (!workItemId) return undefined;
  const prefix = `.docs/work-items/${workItemId}/`;
  return entries.flatMap((entry) => entry.paths).filter((path) => !path.startsWith(prefix));
}

export function preCommit() {
  const root = repositoryRoot();
  const workItems = stagedWorkItems(root);
  const current = currentBranch(root);
  const entries = stagedEntries(root);
  const outsidePlanning = planningBranchViolations(current, entries);
  if (outsidePlanning?.length) {
    const workItemId = PLANNING_BRANCH.exec(current)[1];
    printLines([...new Set(outsidePlanning)].map((path) => finding(
      `${current} is a planning branch: commits there may only change files under .docs/work-items/${workItemId}/, but ${path} is staged. Commit blocked.`,
      `unstage it with git restore --staged -- ${path}, and commit it on another branch.`,
    )));
    return 1;
  }
  const planningWorkItem = PLANNING_BRANCH.exec(current ?? '')?.[1];
  if (!rejectedRequestsFree(root, entries)) return 1;
  const requestOnly = classifyRequestOnlyWorkItems(root, workItems);
  if (requestOnly === null) return 1;
  const taskProcessing = new Map();
  for (const entry of entries) {
    // Planning revises its own task records on its planning branch before the work item is started.
    if (planningWorkItem && entry.path.startsWith(`.docs/work-items/${planningWorkItem}/`)) continue;
    if (!/^[AMDR]/u.test(entry.status) || !/\.docs\/work-items\/([A-Z]{1,10}-[0-9]+)\/steps\/.*\.(?:yaml|yml|json)$/u.test(entry.path)) continue;
    if (entry.status.startsWith('A')) continue;
    const match = /\.docs\/work-items\/([A-Z]{1,10}-[0-9]+)\/steps\//u.exec(entry.path);
    if (match?.[1]) taskProcessing.set(match[1], true);
  }
  for (const workItemId of taskProcessing.keys()) {
    if (requestOnly.has(workItemId)) continue;
    const workItemPath = `.docs/work-items/${workItemId}/work-item.json`;
    if (!existsSync(resolve(root, workItemPath))) {
      printLines([finding(
        `Task processing for ${workItemId} is staged, but ${workItemPath} does not exist. Commit blocked.`,
        `qualify the work item, or unstage its task records with git restore --staged -- .docs/work-items/${workItemId}/steps/.`,
      )]);
      return 1;
    }
    const workItem = JSON.parse(readFileSync(resolve(root, workItemPath), 'utf8'));
    const expected = workItem.context?.branch?.name;
    if (current !== expected) {
      printLines([finding(
        `Task processing for ${workItemId} is staged on ${current || 'detached HEAD'}, but must be committed on ${expected}. Commit blocked.`,
        `switch to ${expected} (the worktree of the work item) and commit the task records there, or unstage them with git restore --staged -- .docs/work-items/${workItemId}/steps/.`,
      )]);
      return 1;
    }
  }
  // The sdlc CLI ships beside this dispatcher; repository data stays rooted at the consumer root.
  const cliPath = resolve(import.meta.dirname, '..', 'bin/cli.js');
  let status = 0;
  const toValidate = workItems.filter((id) => !requestOnly.has(id) && holdsSdlcRecord(root, id));
  let treeSchemas = null;
  if (toValidate.length > 0) {
    try {
      treeSchemas = treeSchemaRegistry(root);
    } catch (error) {
      printLines([finding(
        `Unable to prepare the schemas in the index for work-item validation: ${error instanceof Error ? error.message : String(error)}. Commit blocked.`,
        'fix the cause named here (an SDLC_CONFIG that names no absolute directory or whose config.json is not a JSON object, or schemas/ in the index that cannot be read or copied), then commit again.',
      )]);
      return 1;
    }
  }
  // WI-0242: a passing run prints nothing. The findings of every failed check are printed first, then the closing
  // line of each failed check, then the notices that apply.
  const findings = [];
  const closingLines = [];
  const notice = noticeFindings(root, entries);
  if (notice.length > 0) {
    findings.push(...notice);
    status = 1;
  }
  const cliFailure = (command) => `make the sdlc CLI at ${cliPath} runnable (node and a built sdlc checkout: yarn build there), check it with node ${cliPath} ${command}, and commit again.`;
  try {
    for (const workItemId of toValidate) {
      const result = spawnSync(process.execPath, [cliPath, 'work-item', 'validate', '--work-item', workItemId, '--json'], {
        cwd: root,
        encoding: 'utf8',
        ...(treeSchemas ? { env: { ...process.env, SDLC_CONFIG: treeSchemas.configRoot } } : {}),
      });
      if (result.error) {
        const command = `work-item validate --work-item ${workItemId}`;
        findings.push(finding(`Unable to run work-item validation for ${workItemId}: ${result.error.message}. Commit blocked.`, cliFailure(command)));
        const raw = [text(result.stdout).trim(), text(result.stderr).trim()].filter(Boolean).join('\n');
        if (raw) findings.push(withRemediation(raw, cliFailure(command)));
        status = status || 1;
      } else if (result.status !== 0) {
        findings.push(...validationFindings(workItemId, result, cliPath));
        closingLines.push(`Work-item validation failed for ${workItemId}. Commit blocked.`);
        status = status || (result.status ?? 1);
      }
    }
  } finally {
    if (treeSchemas) rmSync(treeSchemas.directory, { recursive: true, force: true });
  }
  if (guidelinesStaged(entries)) {
    const check = checkStagedGuidelines(root, cliPath);
    if (check.findings.length > 0) {
      findings.push(...check.findings);
      closingLines.push(GUIDELINES_CLOSING);
      status = status || 1;
    }
  }
  if (testCaseTraceCheckNeeded(root)) {
    // The CLI reads the index git hands this hook (GIT_INDEX_FILE), which is the tree being committed.
    const result = spawnSync(process.execPath, [cliPath, 'hook', 'precommit', 'testCase'], { cwd: root, encoding: 'utf8' });
    if (result.error) {
      findings.push(finding(`Unable to run the test-case trace check: ${result.error.message}. Commit blocked.`, cliFailure('hook precommit testCase')));
      const raw = [text(result.stdout).trim(), text(result.stderr).trim()].filter(Boolean).join('\n');
      if (raw) findings.push(withRemediation(raw, cliFailure('hook precommit testCase')));
      status = status || 1;
    } else if (result.status !== 0) {
      // The per-marker listing would bury the findings; only the finding lines are printed.
      findings.push(...traceFindings(result, cliPath));
      closingLines.push('Test-case trace check failed. Fix the findings above and stage the fixes; nothing was changed. Commit blocked.');
      status = status || (result.status ?? 1);
    }
  }
  printLines([...findings, ...closingLines]);
  if (treeSchemas) printNotice('tree-schemas', resolve(import.meta.dirname, '..', 'schemas'));
  return status;
}

/** The text of a git object (`:path` is the index, `<ref>:path` a commit), or undefined when there is none. */
function objectText(root, name) {
  const result = spawnSync('git', ['-C', root, 'show', name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  return result.status === 0 ? result.stdout : undefined;
}

/** WI-0267: whether a request document records the decision `rejected` in its front-matter `acceptance` mapping. */
function requestRecordsRejection(source) {
  if (typeof source !== 'string') return false;
  const lines = source.split(/\r?\n/u);
  if (lines[0] !== FRONT_MATTER_DELIMITER) return false;
  const closing = lines.indexOf(FRONT_MATTER_DELIMITER, 1);
  if (closing < 0) return false;
  const block = lines.slice(1, closing);
  const start = block.findIndex((line) => ACCEPTANCE_KEY.test(line));
  if (start < 0) return false;
  for (const line of block.slice(start + 1)) {
    if (/^\S/u.test(line)) break;
    if (REJECTED_DECISION.test(line)) return true;
  }
  return false;
}

/**
 * WI-0267: a rejected request is never planned (.docs/work-item-request-acceptance/stage.md, "Rejected"). Refuses a
 * commit that adds `.docs/work-items/<ID>/work-item.json` (a staged addition, or the destination of a rename or copy)
 * while the work item's request in the index, or committed on the primary branch (master, else main), records the
 * decision `rejected`; the primary branch's copy catches a planning branch cut before the rejection. Prints one finding
 * per work item and returns false when the commit is blocked.
 */
function rejectedRequestsFree(root, entries) {
  const added = [...new Set(entries
    .filter((entry) => /^[ARC]/u.test(entry.status) && WORK_ITEM_RECORD_PATH.test(entry.path))
    .map((entry) => WORK_ITEM_PATH.exec(entry.path)[1]))];
  if (added.length === 0) return true;
  const primary = ['master', 'main'].find((branch) => spawnSync('git', ['-C', root, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`], { stdio: 'ignore' }).status === 0);
  const findings = [];
  for (const workItemId of added) {
    const requestPath = `.docs/work-items/${workItemId}/work-item-request.md`;
    const where = requestRecordsRejection(objectText(root, `:${requestPath}`)) ? 'in the index'
      : primary !== undefined && requestRecordsRejection(objectText(root, `${primary}:${requestPath}`)) ? `on ${primary}` : undefined;
    if (where === undefined) continue;
    findings.push(finding(
      `${workItemId} has a rejected request: ${requestPath} records the decision rejected ${where}, so no work-item.json may be added for it. Commit blocked.`,
      `do not plan a rejected request: unstage the record with git restore --staged -- .docs/work-items/${workItemId}/work-item.json, or, if the owner changes the request's decision on the primary branch, bring this branch up to date and commit again.`,
    ));
  }
  printLines(findings);
  return findings.length === 0;
}

/**
 * WI-0263: whether the staged entries add, modify, rename to, copy to or change the type of the repository guidelines
 * file. A deletion is not checked: nothing remains to validate.
 */
function guidelinesStaged(entries) {
  return entries.some((entry) => /^[AMRCT]/u.test(entry.status) && entry.path === GUIDELINES_PATH);
}

/**
 * WI-0263: validate the staged content of the repository guidelines file, never the working-tree copy, with the CLI
 * beside this dispatcher (`guidelines validate --file --json` on a temporary copy of the staged blob). Returns the
 * findings, each with its remediation: the CLI's findings, or one finding of the whole output when the CLI cannot run
 * or prints no report. The findings are the same strings `sdlc guidelines validate` prints.
 */
function checkStagedGuidelines(root, cliPath) {
  const remediation = `fix ${GUIDELINES_PATH} and stage it (or unstage it with git restore --staged -- ${GUIDELINES_PATH}), check it with node ${cliPath} guidelines validate --file ${GUIDELINES_PATH}, and commit again; if the sdlc CLI itself failed to run, rebuild it with yarn build in the sdlc checkout first.`;
  const directory = mkdtempSync(join(tmpdir(), 'sdlc-staged-guidelines-'));
  try {
    const copy = join(directory, 'repository-guidelines.md');
    writeFileSync(copy, gitOutput(root, ['show', `:${GUIDELINES_PATH}`]));
    const result = spawnSync(process.execPath, [cliPath, 'guidelines', 'validate', '--file', copy, '--json'], { cwd: root, encoding: 'utf8' });
    if (result.error) {
      return { findings: [finding(`Unable to run the repository guidelines check: ${result.error.message}. Commit blocked.`, remediation)] };
    }
    let report;
    try {
      report = JSON.parse(text(result.stdout));
    } catch {
      report = undefined;
    }
    if (result.status === 0 && report?.valid === true) return { findings: [] };
    if (Array.isArray(report?.findings) && report.findings.length > 0 && report.findings.every((entry) => typeof entry === 'string')) {
      return { findings: report.findings.map((entry) => finding(`${GUIDELINES_PATH}: ${entry}`, remediation)) };
    }
    const raw = [text(result.stdout).trim(), text(result.stderr).trim()].filter(Boolean).join('\n');
    return { findings: [withRemediation(raw || `guidelines validate exited with status ${result.status ?? result.signal} and printed nothing.`, remediation)] };
  } catch (error) {
    return { findings: [finding(`Unable to read the staged ${GUIDELINES_PATH}: ${error instanceof Error ? error.message : String(error)}. Commit blocked.`, remediation)] };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/**
 * WI-0187: the schema registry for the `work-item validate` runs of pre-commit. In the sdlc repository, an index
 * holding a package.json with the `name` of the package.json beside this dispatcher and files under schemas/, staged
 * work items are validated with the schemas of the tree being committed: when the index's schemas/ differ from the
 * schemas/ beside this dispatcher (the main checkout's, which the CLI selects by default), they are copied into a
 * temporary registry, and a configuration layer that selects it through the CLI's schemaRegistryRoot is written for
 * SDLC_CONFIG. Returns { directory, configRoot }, or null when the CLI keeps its own schemas: in every other
 * repository (a consumer), and when the index's schemas equal the main checkout's. Throws when the index's schemas
 * cannot be read or copied; the caller blocks the commit.
 */
function treeSchemaRegistry(root) {
  const dispatcherRoot = resolve(import.meta.dirname, '..');
  const indexPackage = spawnSync('git', ['-C', root, 'show', ':package.json'], { encoding: 'utf8' });
  if (indexPackage.status !== 0) return null;
  const indexName = packageName(indexPackage.stdout);
  if (indexName === undefined) return null;
  let dispatcherName;
  try {
    dispatcherName = packageName(readFileSync(resolve(dispatcherRoot, 'package.json'), 'utf8'));
  } catch {
    return null;
  }
  if (indexName !== dispatcherName) return null;
  const indexed = new Map();
  for (const line of gitOutput(root, ['ls-files', '--stage', '-z', '--', 'schemas/']).split('\0').filter(Boolean)) {
    const tab = line.indexOf('\t');
    indexed.set(line.slice(tab + 1), line.slice(0, tab).split(' ')[1]);
  }
  if (indexed.size === 0) return null;
  if (sameFiles(indexed, dispatcherRoot, 'schemas')) return null;

  const layer = callerConfigurationLayer();
  const directory = mkdtempSync(join(tmpdir(), 'sdlc-pre-commit-schemas-'));
  try {
    const registry = join(directory, 'registry');
    const configRoot = join(directory, 'config');
    mkdirSync(registry);
    mkdirSync(configRoot);
    // checkout-index reads the index Git hands this hook (GIT_INDEX_FILE): the tree being committed.
    const copied = spawnSync('git', ['-C', root, 'checkout-index', `--prefix=${registry}/`, '-z', '--stdin'], {
      encoding: 'utf8',
      input: [...indexed.keys()].join('\0'),
    });
    if (copied.error) throw copied.error;
    if (copied.status !== 0) throw new Error(`git checkout-index exited ${copied.status}: ${copied.stderr.trim()}`);
    writeFileSync(join(configRoot, 'config.json'), `${JSON.stringify({ ...layer, schema: SDLC_CONFIG_SCHEMA, schemaRegistryRoot: registry })}\n`);
    return { directory, configRoot };
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}

/** The string `name` of a package.json source, or undefined when it has none or is not valid JSON. */
function packageName(source) {
  try {
    const name = JSON.parse(source)?.name;
    return typeof name === 'string' ? name : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether the files under <base>/<directory> are exactly the indexed paths (repository-relative, under
 * <directory>/), each with the bytes of its indexed object. Objects are compared by their Git blob id, computed with
 * the hash function whose length the indexed ids have.
 */
function sameFiles(indexed, base, directory) {
  const top = join(base, directory);
  if (!statSync(top, { throwIfNoEntry: false })?.isDirectory()) return false;
  const files = readdirSync(top, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile() || entry.isSymbolicLink());
  if (files.length !== indexed.size) return false;
  for (const entry of files) {
    const absolute = join(entry.parentPath, entry.name);
    const path = relative(base, absolute).split(sep).join('/');
    const object = indexed.get(path);
    if (!object) return false;
    const bytes = entry.isSymbolicLink() ? Buffer.from(readlinkSync(absolute)) : readFileSync(absolute);
    const hash = createHash(object.length === 64 ? 'sha256' : 'sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    if (hash !== object) return false;
  }
  return true;
}

/**
 * The configuration layer that the caller's SDLC_CONFIG names, so that the layer selecting the tree's schemas keeps
 * its other properties: an empty object when SDLC_CONFIG is unset or its directory holds no config.json. Throws when
 * SDLC_CONFIG names no directory or its config.json is not a JSON object, which the CLI would refuse as well.
 */
function callerConfigurationLayer() {
  const directory = process.env.SDLC_CONFIG;
  if (directory === undefined) return {};
  if (!isAbsolute(directory) || !statSync(directory, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`SDLC_CONFIG does not name an absolute directory: ${directory}`);
  }
  const path = join(directory, 'config.json');
  if (!existsSync(path)) return {};
  const value = JSON.parse(readFileSync(path, 'utf8'));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${path} is not a JSON object`);
  return value;
}

/**
 * Whether the staged index can affect test-case traceability: a staged task record, or a staged line added or
 * removed that contains `SDLC-TEST-CASE:`. A cheap superset of what `hook precommit testCase` checks, so unrelated
 * commits do not start the CLI.
 */
function testCaseTraceCheckNeeded(root) {
  // Concluding a conflicted merge diffs against the first parent only, which would attribute the other parent's
  // history to this commit. Merges are checked like clean merges (pre-merge-commit): not at all; their branch
  // commits were checked.
  if (spawnSync('git', ['-C', root, 'rev-parse', '-q', '--verify', 'MERGE_HEAD'], { encoding: 'utf8' }).status === 0) return false;
  const staged = git(root, ['diff', '--cached', '--name-only', '-z', '--no-renames']).split('\0');
  if (staged.some((path) => TASK_RECORD_PATH.test(path))) return true;
  // Without rename detection a moved file shows every line, so -G sees markers that only changed path.
  if (git(root, ['diff', '--cached', '--name-only', '-z', '--no-renames', '-G', 'SDLC-TEST-CASE:']).length > 0) return true;
  // A fence edit in Markdown can turn an unchanged line into a marker, so staged Markdown holding one counts too.
  const markdown = staged.filter((path) => /\.(?:md|markdown)$/iu.test(path));
  if (markdown.length === 0) return false;
  const result = spawnSync('git', ['--literal-pathspecs', '-C', root, 'grep', '--cached', '-l', '-I', '-F', '-e', 'SDLC-TEST-CASE:', '--', ...markdown], { encoding: 'utf8' });
  return result.status === 0 && result.stdout.trim().length > 0;
}

export function preMergeCommit() { return 0; }

export function prePush(args = [], stdin = '') {
  const root = repositoryRoot();
  const branch = currentBranch(root);
  const remoteName = args[0] || '';
  const updates = stdin.trim().split('\n').filter(Boolean).map((line) => {
    const [localRef, localSha, remoteRef, remoteSha] = line.trim().split(/\s+/u);
    return { localRef, localSha, remoteRef, remoteSha };
  });
  const pushedTags = updates.filter((update) => update.remoteRef?.startsWith('refs/tags/'));
  if (!/^(?:main|master)$/u.test(branch)) {
    const releaseTags = pushedTags.map((update) => update.remoteRef.slice('refs/tags/'.length)).filter((name) => SEMVER_TAG.test(name));
    if (releaseTags.length > 0) {
      printLines([finding(
        `Release tags are only allowed on the primary branch; current branch is ${branch || 'detached HEAD'}.`,
        `push without the SemVer tag ${releaseTags.join(', ')}, and create and push the annotated release tag from main or master after the merge.`,
      )]);
      return 1;
    }
    return 0;
  }
  if (releasePolicyDisabled(root)) {
    printNotice('release-policy-disabled');
    return 0;
  }
  // WI-0172: a release goes to one remote; Git passes the name of the remote it pushes to, or its URL, as args[0].
  const release = releaseRemote(root);
  const releaseRefs = updates.map((update) => update.remoteRef).filter(isReleaseRef);
  if (remoteName !== release && releaseRefs.length > 0) {
    printLines([finding(
      `The primary branch and SemVer release tags are pushed only to the release remote ${release}; this push to ${remoteName} updates ${releaseRefs.join(', ')}.`,
      `push to ${release}, or name another release remote for this clone with git config --local sdlc.releaseRemote <name>.`,
    )]);
    return 1;
  }

  const branchUpdate = updates.find((update) => update.localRef === `refs/heads/${branch}`);
  const localSha = branchUpdate?.localSha || git(root, ['rev-parse', 'HEAD']);
  const previousSha = branchUpdate?.remoteSha || ZERO_SHA;
  const baseSha = previousSha === ZERO_SHA ? localSha : previousSha;
  const completed = changedCompletedWorkItems(root, baseSha, localSha);
  const packageChanged = git(root, ['diff', '--name-only', `${baseSha}..${localSha}`]).split('\n').includes('package.json');
  if (completed.length === 0 && !packageChanged) return validatePrimaryTagUpdates(root, updates, remoteName, localSha, null);
  const packagePath = resolve(root, 'package.json');
  if (!existsSync(packagePath)) {
    // The notice follows the finding of a refused push (WI-0242).
    const status = validatePrimaryTagUpdates(root, updates, remoteName, localSha, null);
    printNotice('package-json-missing');
    return status;
  }
  let packageVersion;
  try {
    packageVersion = JSON.parse(readFileSync(packagePath, 'utf8'))?.version;
  } catch {
    printLines([finding(
      'package.json cannot be read or parsed as JSON; the primary-branch release version check cannot run.',
      'fix package.json so that it is valid JSON with a "version", commit the fix, and push again.',
    )]);
    return 1;
  }
  const impact = completed.reduce((highest, item) => Math.max(highest, { revision: 1, minor: 2, major: 3 }[item.impact] || 0), 0);
  let expected = packageVersion;
  if (completed.length > 0) {
    const baseline = releaseBaseline(root, baseSha);
    expected = nextVersion(baseline, impact);
    // WI-0387: a major impact on a 0.x baseline does not require 1.0.0; a 0.x version from the next minor version on is
    // accepted too, and the release tag is then the one of that version.
    const lowestZeroMajor = impact === 3 && Number(baseline.split('.')[0]) === 0 ? nextVersion(baseline, 2) : null;
    if (lowestZeroMajor && isZeroMajorFrom(packageVersion, lowestZeroMajor)) expected = packageVersion;
    if (packageVersion !== expected) {
      const required = lowestZeroMajor ? `a 0.x version from ${lowestZeroMajor} on, or ${expected}` : expected;
      const remediation = lowestZeroMajor
        ? `set "version" in package.json to ${lowestZeroMajor}, a later 0.x version or ${expected} and commit it, create the annotated tag of that version at that commit with git tag --annotate <version> -m "Release <version>", and push the branch together with the tag.`
        : `set "version" in package.json to ${expected} and commit it, create the annotated tag ${expected} at that commit with git tag --annotate ${expected} -m "Release ${expected}", and push the branch together with the tag.`;
      printLines([finding(
        `Primary release version mismatch: completed work items require ${required}, but package.json contains ${packageVersion}. Human intervention is required; the hook will not rewrite the version.`,
        remediation,
      )]);
      return 1;
    }
  }
  return validatePrimaryTagUpdates(root, updates, remoteName, localSha, expected);
}

/** WI-0146: `git config --local sdlc.releasePolicy false` opts a clone out of the primary-branch release checks. */
function releasePolicyDisabled(root) {
  const setting = spawnSync('git', ['-C', root, 'config', '--local', '--type=bool', '--get', 'sdlc.releasePolicy'], { encoding: 'utf8' });
  return setting.status === 0 && setting.stdout.trim() === 'false';
}

/**
 * WI-0172: the one remote a release is pushed to, `sdlc.releaseRemote` of the clone's local Git configuration, or
 * `origin` when that is not set or empty.
 */
function releaseRemote(root) {
  const setting = spawnSync('git', ['-C', root, 'config', '--local', '--get', 'sdlc.releaseRemote'], { encoding: 'utf8' });
  return (setting.status === 0 && setting.stdout.trim()) || 'origin';
}

/** WI-0172: whether a ref on the remote belongs to a release: the primary branch, `main` or `master`, or a SemVer tag. */
function isReleaseRef(ref = '') {
  if (ref === 'refs/heads/main' || ref === 'refs/heads/master') return true;
  return ref.startsWith('refs/tags/') && SEMVER_TAG.test(ref.slice('refs/tags/'.length));
}

/**
 * WI-0146: the highest annotated SemVer tag reachable from the base commit; without one, the X.Y.Z version of
 * package.json in the base commit; otherwise 0.0.0. Lightweight tags are never the baseline.
 */
function releaseBaseline(root, baseSha) {
  return highestAnnotatedSemverTag(root, baseSha) || packageVersionAt(root, baseSha) || '0.0.0';
}

/** The X.Y.Z version of package.json in a commit, or null when the file is missing, unparsable, or has none. */
function packageVersionAt(root, sha) {
  const shown = spawnSync('git', ['-C', root, 'show', `${sha}:package.json`], { encoding: 'utf8' });
  if (shown.status !== 0) return null;
  try {
    const version = JSON.parse(shown.stdout)?.version;
    return typeof version === 'string' && SEMVER_TAG.test(version) ? version : null;
  } catch {
    return null;
  }
}

export function prepareCommitMsg() { return 0; }
export function pushToCheckout() { return 0; }
export function preReceive() { return 0; }
export function update() { return 0; }
export function procReceive() { return 0; }
export function postReceive() { return 0; }
export function referenceTransaction() { return 0; }
export function preAutoGc() { return 0; }
export function postRewrite() { return 0; }
export function sendemailValidate() { return 0; }
export function fsmonitorWatchman() { return 0; }
export function p4Changelist() { return 0; }
export function p4PrepareChangelist() { return 0; }
export function p4PostChangelist() { return 0; }
export function p4PreSubmit() { return 0; }
export function postIndexChange() { return 0; }

const HANDLERS = new Map([
  ['applypatch-msg', applypatchMsg],
  ['pre-applypatch', preApplypatch],
  ['post-applypatch', postApplypatch],
  ['pre-commit', preCommit],
  ['pre-merge-commit', preMergeCommit],
  ['prepare-commit-msg', prepareCommitMsg],
  ['commit-msg', commitMsg],
  ['post-commit', postCommit],
  ['pre-rebase', preRebase],
  ['post-checkout', postCheckout],
  ['post-merge', postMerge],
  ['pre-push', prePush],
  ['pre-receive', preReceive],
  ['update', update],
  ['proc-receive', procReceive],
  ['post-receive', postReceive],
  ['post-update', postUpdate],
  ['reference-transaction', referenceTransaction],
  ['push-to-checkout', pushToCheckout],
  ['pre-auto-gc', preAutoGc],
  ['post-rewrite', postRewrite],
  ['sendemail-validate', sendemailValidate],
  ['fsmonitor-watchman', fsmonitorWatchman],
  ['p4-changelist', p4Changelist],
  ['p4-prepare-changelist', p4PrepareChangelist],
  ['p4-post-changelist', p4PostChangelist],
  ['p4-pre-submit', p4PreSubmit],
  ['post-index-change', postIndexChange],
]);

export function dispatch(args = process.argv.slice(2), stdin = readFileSync(0, 'utf8')) {
  const [hookName, ...hookArgs] = args;
  if (hookName !== 'dispatch') throw new Error('Usage: node scripts/git_hooks.mjs dispatch <hook-name> [args...]');
  const handler = HANDLERS.get(hookArgs[0]);
  if (!handler) {
    const supported = ALL_GIT_HOOKS.join(', ');
    printLines([finding(
      `Unknown Git hook "${hookArgs[0] ?? ''}". Supported hooks: ${supported}.`,
      `call the dispatcher with one of the supported hook names, or reinstall the hook wrappers with node ${resolve(import.meta.dirname, 'install.mjs')} --hooks.`,
    )]);
    return 1;
  }
  return handler(hookArgs.slice(1), stdin);
}

function stagedWorkItems(root) {
  const staged = git(root, ['diff', '--cached', '--name-only', '-z']);
  const ids = new Set();
  for (const path of staged.split('\0')) {
    const match = WORK_ITEM_PATH.exec(path);
    if (match?.[1]) ids.add(match[1]);
  }
  return [...ids].sort();
}

/**
 * WI-0049: classify the staged work items from the index before any validation runs. A staged deletion of a
 * work-item.json blocks the commit, whatever the worktree holds. A work item is request-only when the index lists
 * exactly its work-item-request.md under its directory, or exactly that request and its work-item-score.json, the
 * score record that sdlc-work-item-scorer commits on the planning branch before the planner runs (WI-0294); any other
 * file beside them, and a score record beside a work-item.json, leave it to validation as before. The request must
 * start with a level-one heading or a closed front-matter block with a title (WI-0072, requestDocumentHasTitle),
 * and the work item is then exempt from work-item validate and the task-processing branch check, because there is
 * no work-item.json to validate.
 * Returns the request-only IDs, or null after printing why the commit is blocked.
 */
function classifyRequestOnlyWorkItems(root, workItemIds) {
  const deletedRecords = gitOutput(root, ['diff', '--cached', '--name-only', '--diff-filter=D', '--no-renames', '-z'])
    .split('\0')
    .filter((path) => WORK_ITEM_RECORD_PATH.test(path));
  if (deletedRecords.length > 0) {
    printLines(deletedRecords.map((path) => finding(
      `Staged deletion of ${path} is not allowed: a work item keeps its work-item.json once qualified. Commit blocked.`,
      `unstage the deletion and keep the worktree copy with git restore --staged -- ${path}; if the file is also missing from the worktree, then restore it with git restore --worktree -- ${path}.`,
    )));
    return null;
  }
  const requestOnly = new Set();
  const invalidRequests = [];
  for (const workItemId of workItemIds) {
    const requestPath = `.docs/work-items/${workItemId}/work-item-request.md`;
    const indexed = gitOutput(root, ['ls-files', '-z', '--', `.docs/work-items/${workItemId}/`]).split('\0').filter(Boolean);
    const scoreRecordPath = `.docs/work-items/${workItemId}/work-item-score.json`;
    const requestAlone = indexed.length === 1 && indexed[0] === requestPath;
    const requestAndScore = indexed.length === 2 && indexed.includes(requestPath) && indexed.includes(scoreRecordPath);
    if (!requestAlone && !requestAndScore) continue;
    if (!requestDocumentHasTitle(gitOutput(root, ['show', `:${requestPath}`]))) invalidRequests.push(requestPath);
    requestOnly.add(workItemId);
  }
  if (invalidRequests.length > 0) {
    printLines(invalidRequests.map((path) => finding(
      `Invalid work-item request document: ${path} must start with a level-one heading such as "# Title" or with a closed front-matter block (--- lines) that has a title. Commit blocked.`,
      'make its first line a "# Title" heading, or open it with a front-matter block that has a title: line and is closed by a --- line, and stage it again.',
    )));
    return null;
  }
  // WI-0242: a request-only work item is skipped without a notice.
  return requestOnly;
}

/**
 * WI-0255: true when the index or HEAD holds an sdlc record of a work item: its work-item-request.md, its
 * work-item.json or a task record (TASK_RECORD_PATH) under its directory. A directory that holds none, and never held one at
 * HEAD, is not an sdlc work item (a consumer repository's earlier-format work item, for example): it is not validated.
 * An unborn HEAD lists nothing.
 */
function holdsSdlcRecord(root, workItemId) {
  const directory = `.docs/work-items/${workItemId}/`;
  const isRecord = (path) => path === `${directory}work-item-request.md` || path === `${directory}work-item.json` || (path.startsWith(directory) && TASK_RECORD_PATH.test(path));
  const indexed = gitOutput(root, ['ls-files', '-z', '--', directory]).split('\0');
  if (indexed.some(isRecord)) return true;
  const atHead = spawnSync('git', ['-C', root, 'ls-tree', '-r', '--name-only', '-z', 'HEAD', '--', directory], { encoding: 'utf8' });
  return atHead.status === 0 && atHead.stdout.split('\0').some(isRecord);
}

/**
 * WI-0072: true when a request document starts with a level-one heading, or with a front-matter block (a first
 * line `---` and a later `---` line) that has a top-level `title:` line with a value.
 */
function requestDocumentHasTitle(source) {
  const lines = source.split(/\r?\n/u);
  if (lines[0] !== FRONT_MATTER_DELIMITER) return Boolean(REQUEST_DOCUMENT_TITLE.exec(lines[0] ?? '')?.[1]);
  const closing = lines.indexOf(FRONT_MATTER_DELIMITER, 1);
  return closing > 0 && lines.slice(1, closing).some((line) => FRONT_MATTER_TITLE.test(line));
}

/** Raw git output, untrimmed, so blob content and NUL-separated lists keep their exact bytes. */
function gitOutput(repositoryRoot, args) {
  return execFileSync('git', ['-C', repositoryRoot, ...args], { encoding: 'utf8' });
}

function stagedEntries(root) {
  const output = git(root, ['diff', '--cached', '--name-status', '-z']);
  const parts = output.split('\0').filter(Boolean);
  const entries = [];
  // Renames and copies (R<score>, C<score>) list the source and then the destination path.
  for (let index = 0; index < parts.length;) {
    const status = parts[index] ?? '';
    const count = /^[RC]/u.test(status) ? 2 : 1;
    const paths = parts.slice(index + 1, index + 1 + count);
    entries.push({ status, path: paths.at(-1) ?? '', paths });
    index += 1 + count;
  }
  return entries;
}

function currentBranch(root) {
  return git(root, ['branch', '--show-current']);
}

function changedCompletedWorkItems(root, oldSha, newSha) {
  const base = /^0+$/.test(oldSha) ? git(root, ['rev-list', '--max-parents=0', newSha]).split('\n')[0] : oldSha;
  const names = git(root, ['diff', '--name-only', `${base}..${newSha}`]).split('\n').filter(Boolean);
  const ids = new Set(names.map((name) => /^\.docs\/work-items\/([A-Z]{1,10}-[0-9]+)\//u.exec(name)?.[1]).filter(Boolean));
  const result = [];
  for (const id of ids) {
    try {
      const value = JSON.parse(spawnSync('git', ['-C', root, 'show', `${newSha}:.docs/work-items/${id}/work-item.json`], { encoding: 'utf8' }).stdout);
      const previous = /^0+$/.test(oldSha)
        ? null
        : JSON.parse(spawnSync('git', ['-C', root, 'show', `${oldSha}:.docs/work-items/${id}/work-item.json`], { encoding: 'utf8' }).stdout || 'null');
      if (value.status === 'complete' && previous?.status !== 'complete' && value.versionSuggestion?.impact) result.push({ id, impact: value.versionSuggestion.impact });
    } catch {
      // The normal work-item validation path reports malformed records; pre-push only skips unreadable candidates.
    }
  }
  return result;
}

function highestAnnotatedSemverTag(root, sha) {
  const tags = git(root, ['tag', '--merged', sha, '--list']).split('\n').filter((tag) => SEMVER_TAG.test(tag));
  const valid = tags.filter((tag) => {
    const type = spawnSync('git', ['-C', root, 'cat-file', '-t', `refs/tags/${tag}`], { encoding: 'utf8' });
    const ancestor = spawnSync('git', ['-C', root, 'merge-base', '--is-ancestor', `${tag}^{}`, sha]);
    return type.status === 0 && type.stdout.trim() === 'tag' && ancestor.status === 0;
  });
  return valid.sort(compareVersions).at(-1) || null;
}

function compareVersions(left, right) {
  const a = left.split('.').map(Number);
  const b = right.split('.').map(Number);
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

function isZeroMajorFrom(version, lowest) {
  return typeof version === 'string' && ZERO_MAJOR_VERSION.test(version) && compareVersions(version, lowest) >= 0;
}

function nextVersion(base, impact) {
  const [major, minor, patch] = base.split('.').map(Number);
  if (impact >= 3) return `${major + 1}.0.0`;
  if (impact === 2) return `${major}.${minor + 1}.0`;
  return `${major}.${minor}.${patch + 1}`;
}

function validatePrimaryTagUpdates(root, updates, remoteName, localSha, expected) {
  const semverTagUpdates = updates.filter((update) => update.remoteRef?.startsWith('refs/tags/') && SEMVER_TAG.test(update.remoteRef.slice('refs/tags/'.length)));
  if (!expected) {
    const deletions = semverTagUpdates.filter((update) => update.localSha === ZERO_SHA);
    if (deletions.length > 0) {
      printLines([finding(
        'Deleting a primary-branch SemVer release tag is not allowed.',
        `leave the deletion of ${deletions.map((update) => update.remoteRef).join(', ')} out of the push; release tags are immutable.`,
      )]);
      return 1;
    }
    return 0;
  }
  const tagUpdate = semverTagUpdates.find((update) => update.remoteRef === `refs/tags/${expected}`);
  const tagObject = spawnSync('git', ['-C', root, 'rev-parse', `refs/tags/${expected}`], { encoding: 'utf8' });
  const tagType = spawnSync('git', ['-C', root, 'cat-file', '-t', `refs/tags/${expected}`], { encoding: 'utf8' });
  const tagCommit = spawnSync('git', ['-C', root, 'rev-parse', `refs/tags/${expected}^{}`], { encoding: 'utf8' });
  if (tagType.status !== 0 || tagType.stdout.trim() !== 'tag' || tagCommit.stdout.trim() !== localSha || !tagUpdate || tagUpdate.localSha !== tagObject.stdout.trim()) {
    printLines([finding(
      `Primary release requires annotated tag ${expected} at the primary branch tip ${localSha}, and that exact tag must be included in the push.`,
      `create it with git tag --annotate ${expected} -m "Release ${expected}" ${localSha} (unless an annotated tag ${expected} already points there), and push the branch together with refs/tags/${expected}.`,
    )]);
    return 1;
  }
  for (const update of semverTagUpdates) {
    const name = update.remoteRef.slice('refs/tags/'.length);
    if (name !== expected || update.localSha === ZERO_SHA || (update.remoteSha !== ZERO_SHA && update.remoteSha !== update.localSha)) {
      printLines([finding(
        `SemVer tag update ${name} is not the required immutable primary release tag ${expected}.`,
        `leave ${update.remoteRef} out of the push, and push only the new annotated tag ${expected} with the branch; existing release tags are never moved or deleted.`,
      )]);
      return 1;
    }
  }
  if (remoteName) {
    const remote = spawnSync('git', ['-C', root, 'ls-remote', '--tags', remoteName, `refs/tags/${expected}`], { encoding: 'utf8' });
    if (remote.status !== 0) return 0;
  }
  return 0;
}

if (process.argv[2] === 'dispatch') {
  process.exitCode = dispatch(process.argv.slice(2));
}