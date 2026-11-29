#!/usr/bin/env node

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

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
const SEMVER_TAG = /^\d+\.\d+\.\d+$/u;
// The `schema` of an sdlc configuration layer (SDLC_CONFIG_SCHEMA in src/core/configuration.ts).
const SDLC_CONFIG_SCHEMA = 'https://schemas.handschuh.dev/sdlc/config/v1';
const ZERO_SHA = '0'.repeat(40);

function git(repositoryRoot, args) {
  return execFileSync('git', ['-C', repositoryRoot, ...args], { encoding: 'utf8' }).trim();
}

function repositoryRoot() {
  return git(process.cwd(), ['rev-parse', '--show-toplevel']);
}

function output(result, stream) {
  const value = typeof result === 'string' ? result : result ? result.toString() : '';
  if (value) stream.write(value);
}

export function applypatchMsg() { return 0; }
export function preApplypatch() { return 0; }
export function postApplypatch() { return 0; }
export function postMerge() {
  const root = repositoryRoot();
  const branch = currentBranch(root);
  console.error(`Post-merge reminder for ${branch}: verify completed work items, calculate the required SemVer impact, create the annotated release tag only on main/master, and push the primary branch and tag when a remote exists.`);
  return 0;
}

export function postUpdate() { return 0; }
export function commitMsg() { return 0; }
export function postCommit() { return 0; }
export function preRebase() { return 0; }
export function postCheckout() { return 0; }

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
    console.error(`${current} is a planning branch: commits there may only change files under .docs/work-items/${workItemId}/. Unstage these paths and retry:\n${outsidePlanning.map((path) => `  ${path}`).join('\n')}`);
    return 1;
  }
  const planningWorkItem = PLANNING_BRANCH.exec(current ?? '')?.[1];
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
      console.error(`Task processing for ${workItemId} is staged, but ${workItemPath} does not exist. Qualify the work item or unstage its task records. Commit blocked.`);
      return 1;
    }
    const workItem = JSON.parse(readFileSync(resolve(root, workItemPath), 'utf8'));
    const expected = workItem.context?.branch?.name;
    if (current !== expected) {
      console.error(`Task processing for ${workItemId} is staged on ${current || 'detached HEAD'}, but must be committed on ${expected}. Switch branches and retry.`);
      return 1;
    }
  }
  // The sdlc CLI ships beside this dispatcher; repository data stays rooted at the consumer root.
  const cliPath = resolve(import.meta.dirname, '..', 'bin/cli.js');
  let status = 0;
  const toValidate = workItems.filter((id) => !requestOnly.has(id));
  let treeSchemas = null;
  if (toValidate.length > 0) {
    try {
      treeSchemas = treeSchemaRegistry(root);
    } catch (error) {
      console.error(`Unable to prepare the schemas in the index for work-item validation: ${error instanceof Error ? error.message : String(error)}. Commit blocked.`);
      return 1;
    }
  }
  try {
    if (treeSchemas) console.log(`Validating staged work items with the schemas of the tree being committed (schemas/ in the index), not with the main checkout's schemas in ${resolve(import.meta.dirname, '..', 'schemas')}, because they differ.`);
    for (const workItemId of toValidate) {
      const result = spawnSync(process.execPath, [cliPath, 'work-item', 'validate', '--work-item', workItemId, '--json'], {
        cwd: root,
        encoding: 'utf8',
        ...(treeSchemas ? { env: { ...process.env, SDLC_CONFIG: treeSchemas.configRoot } } : {}),
      });
      output(result.stdout, process.stdout);
      output(result.stderr, process.stderr);
      if (result.error) {
        console.error(`Unable to run work-item validation for ${workItemId}: ${result.error.message}`);
        status = status || 1;
      } else if (result.status !== 0) {
        console.error(`Work-item validation failed for ${workItemId}. Commit blocked.`);
        status = status || (result.status ?? 1);
      }
    }
  } finally {
    if (treeSchemas) rmSync(treeSchemas.directory, { recursive: true, force: true });
  }
  if (testCaseTraceCheckNeeded(root)) {
    // The CLI reads the index git hands this hook (GIT_INDEX_FILE), which is the tree being committed.
    const result = spawnSync(process.execPath, [cliPath, 'hook', 'precommit', 'testCase'], { cwd: root, encoding: 'utf8' });
    // A passing check stays quiet; its per-marker listing would repeat on every commit that edits a test file.
    if (result.status !== 0) output(result.stdout, process.stdout);
    output(result.stderr, process.stderr);
    if (result.error) {
      console.error(`Unable to run the test-case trace check: ${result.error.message}. Commit blocked.`);
      status = status || 1;
    } else if (result.status !== 0) {
      console.error('Test-case trace check failed. Fix the findings above and stage the fixes; nothing was changed. Commit blocked.');
      status = status || (result.status ?? 1);
    }
  }
  return status;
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
    if (pushedTags.some((update) => SEMVER_TAG.test(update.remoteRef.slice('refs/tags/'.length)))) {
      console.error(`Release tags are only allowed on the primary branch; current branch is ${branch || 'detached HEAD'}.`);
      return 1;
    }
    return 0;
  }
  if (releasePolicyDisabled(root)) {
    console.error('sdlc.releasePolicy is false in the local Git configuration of this clone; the primary-branch release checks are skipped.');
    return 0;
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
    console.error('package.json does not exist in this repository; the primary-branch release version check is skipped.');
    return validatePrimaryTagUpdates(root, updates, remoteName, localSha, null);
  }
  let packageVersion;
  try {
    packageVersion = JSON.parse(readFileSync(packagePath, 'utf8'))?.version;
  } catch {
    console.error('package.json cannot be read or parsed as JSON; the primary-branch release version check cannot run. Fix package.json and push again.');
    return 1;
  }
  const impact = completed.reduce((highest, item) => Math.max(highest, { revision: 1, minor: 2, major: 3 }[item.impact] || 0), 0);
  const expected = completed.length > 0 ? nextVersion(releaseBaseline(root, baseSha), impact) : packageVersion;
  if (packageVersion !== expected) {
    console.error(`Primary release version mismatch: completed work items require ${expected}, but package.json contains ${packageVersion}. Human intervention is required; the hook will not rewrite the version.`);
    return 1;
  }
  return validatePrimaryTagUpdates(root, updates, remoteName, localSha, expected);
}

/** WI-0146: `git config --local sdlc.releasePolicy false` opts a clone out of the primary-branch release checks. */
function releasePolicyDisabled(root) {
  const setting = spawnSync('git', ['-C', root, 'config', '--local', '--type=bool', '--get', 'sdlc.releasePolicy'], { encoding: 'utf8' });
  return setting.status === 0 && setting.stdout.trim() === 'false';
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
    console.error(`Unknown Git hook "${hookArgs[0] ?? ''}". Supported hooks: ${supported}`);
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
 * exactly its work-item-request.md under its directory; its request must start with a level-one heading or a
 * closed front-matter block with a title (WI-0072, requestDocumentHasTitle), and it is then exempt from
 * work-item validate and the task-processing branch check, because there is no work-item.json to validate.
 * Returns the request-only IDs, or null after printing why the commit is blocked.
 */
function classifyRequestOnlyWorkItems(root, workItemIds) {
  const deletedRecords = gitOutput(root, ['diff', '--cached', '--name-only', '--diff-filter=D', '--no-renames', '-z'])
    .split('\0')
    .filter((path) => WORK_ITEM_RECORD_PATH.test(path));
  if (deletedRecords.length > 0) {
    for (const path of deletedRecords) {
      console.error(`Staged deletion of ${path} is not allowed: a work item keeps its work-item.json once qualified. Unstage the deletion and keep the worktree copy with git restore --staged -- ${path}; if the file is also missing from the worktree, then restore it with git restore --worktree -- ${path}. Commit blocked.`);
    }
    return null;
  }
  const requestOnly = new Set();
  const invalidRequests = [];
  for (const workItemId of workItemIds) {
    const requestPath = `.docs/work-items/${workItemId}/work-item-request.md`;
    const indexed = gitOutput(root, ['ls-files', '-z', '--', `.docs/work-items/${workItemId}/`]).split('\0').filter(Boolean);
    if (indexed.length !== 1 || indexed[0] !== requestPath) continue;
    if (!requestDocumentHasTitle(gitOutput(root, ['show', `:${requestPath}`]))) invalidRequests.push(requestPath);
    requestOnly.add(workItemId);
  }
  if (invalidRequests.length > 0) {
    for (const path of invalidRequests) {
      console.error(`Invalid work-item request document: ${path} must start with a level-one heading such as "# Title" or with a closed front-matter block (--- lines) that has a title. Commit blocked.`);
    }
    return null;
  }
  for (const workItemId of requestOnly) {
    console.log(`${workItemId} is request-only (only .docs/work-items/${workItemId}/work-item-request.md is in the index); skipping work-item validation.`);
  }
  return requestOnly;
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

function nextVersion(base, impact) {
  const [major, minor, patch] = base.split('.').map(Number);
  if (impact >= 3) return `${major + 1}.0.0`;
  if (impact === 2) return `${major}.${minor + 1}.0`;
  return `${major}.${minor}.${patch + 1}`;
}

function validatePrimaryTagUpdates(root, updates, remoteName, localSha, expected) {
  const semverTagUpdates = updates.filter((update) => update.remoteRef?.startsWith('refs/tags/') && SEMVER_TAG.test(update.remoteRef.slice('refs/tags/'.length)));
  if (!expected) {
    if (semverTagUpdates.some((update) => update.localSha === ZERO_SHA)) {
      console.error('Deleting a primary-branch SemVer release tag is not allowed.');
      return 1;
    }
    return 0;
  }
  const tagUpdate = semverTagUpdates.find((update) => update.remoteRef === `refs/tags/${expected}`);
  const tagObject = spawnSync('git', ['-C', root, 'rev-parse', `refs/tags/${expected}`], { encoding: 'utf8' });
  const tagType = spawnSync('git', ['-C', root, 'cat-file', '-t', `refs/tags/${expected}`], { encoding: 'utf8' });
  const tagCommit = spawnSync('git', ['-C', root, 'rev-parse', `refs/tags/${expected}^{}`], { encoding: 'utf8' });
  if (tagType.status !== 0 || tagType.stdout.trim() !== 'tag' || tagCommit.stdout.trim() !== localSha || !tagUpdate || tagUpdate.localSha !== tagObject.stdout.trim()) {
    console.error(`Primary release requires annotated tag ${expected} at the primary branch tip ${localSha}, and that exact tag must be included in the push.`);
    return 1;
  }
  for (const update of semverTagUpdates) {
    const name = update.remoteRef.slice('refs/tags/'.length);
    if (name !== expected || update.localSha === ZERO_SHA || (update.remoteSha !== ZERO_SHA && update.remoteSha !== update.localSha)) {
      console.error(`SemVer tag update ${name} is not the required immutable primary release tag ${expected}.`);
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