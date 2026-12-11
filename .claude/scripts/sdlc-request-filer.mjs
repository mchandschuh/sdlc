#!/usr/bin/env node
// Files the work-item requests the user approved (WI-0232). The dispatcher (sdlc-claude-entry) starts it as a
// Monitor; it watches only <main checkout>/.claude/.scratch/sdlc-work-item-new/accepted/ of one repository and
// is the only process that commits requests. Agents queue drafts in requires-approval/, and
// `sdlc-orchestrator-state.mjs request approve <key>` moves a draft to accepted/ on the user's answer.
//
// Usage: node <sdlc>/.claude/scripts/sdlc-request-filer.mjs [--repository <path>] [--interval <seconds>] [--once]
//   --once   run one filing pass, print its outcome lines, and exit (used by the tests)
//
// One filing pass:
//   1. Every draft of accepted/ whose header does not parse (see parseRequestDraft in sdlc-orchestrator-lib.mjs)
//      and was last modified at least SETTLE_MS ago is moved to failed/<key>.md, with the reason in
//      failed/<key>.reason. A younger one is left alone: it may still be being written.
//   2. With no valid draft left, the pass ends without taking a lock.
//   3. While the integrator lock or the main-checkout lock is held, the pass prints `waiting for lock` and ends.
//      Otherwise it takes the main-checkout lock as owner `sdlc-request-filer` (the dispatch classification
//      starts no integrator while it holds it), and gives it back at once if the integrator lock was taken
//      in the meantime.
//   4. The main checkout must be on the primary branch, master (the only branch `sdlc work-item new` commits
//      to), with no staged or unstaged change to a tracked file; otherwise every valid draft gets
//      `failed <key>: <reason>` and stays in accepted/.
//   5. Each valid draft, in key order: when a commit on master has the line `Request-Draft: <key>`, the draft
//      is already filed and is deleted. Otherwise `node <sdlc>/bin/cli.js work-item new --title <title>
//      --authored-by <requestedBy> --from-repository <fromRepository> --request <file holding the body>
//      --priority <priority> --message-line 'Request-Draft: <key>' [--message-line <trailer>] --json` runs in the
//      main checkout (WI-0150: the draft's origin; WI-0235: the message lines). Its one request commit is the
//      filing commit: its message is the subject, a blank line, `Request-Draft: <key>`, and, when `commitTrailer`
//      is set, the trailer on the next line. Nothing rewrites it, so master never holds a filed request without
//      its Request-Draft line. Once the commit is confirmed on master, the draft is deleted.
//   6. A filing that fails at any step is undone: when the master tip is one of that filing's own commits,
//      master is moved back to that commit's own parent (compare-and-swap), which is the tip from before the
//      filing unless a commit that is not the filer's reached master in between, and then it is that commit;
//      a commit the filer did not create is never moved past. The request is removed from the main checkout's
//      index and working tree, and the draft is moved to failed/ with the reason. The pass goes on with the
//      next draft. When `work-item new` reported no commit, the tip counts as its request commit only when the undo
//      shows it: the tip sits on `before`, adds exactly one request document,
//      `.docs/work-items/<WI>/work-item-request.md`, under the subject `<WI>: request: <title>`, and that document is
//      the one `work-item new` writes for this draft (its title, priority, origin and body). Otherwise another process
//      made the commit; master stays there and the reason says so.
//   7. The main-checkout lock is released on every path out of the pass.
//   8. Edit drafts (WI-0243: a header with `workItem`, see parseRequestDraft) take the same path with these
//      differences. At the start of every pass, before the settle check, each edit draft of requires-approval/
//      whose target work item is not request-only on master (it has no work-item-request.md, it has a
//      work-item.json, or the branch <target>-planning exists) is moved to failed/ with a reason naming the
//      target and the cause; nothing else is touched and no lock is taken. An edit draft of accepted/ is checked
//      again under the main-checkout lock, with the same outcome. It is applied with `node <sdlc>/bin/cli.js
//      work-item new edit --work-item <target> [--title <title>] [--request <file holding the body>] --json` in
//      the main checkout. `work-item new edit` takes no `--message-line`, so an edit's commit C is replaced on master
//      by a commit with the same tree, parent and author whose message is C's subject, a blank line,
//      `Request-Draft: <key>`, and, when `commitTrailer` is set, a blank line and the trailer (`git commit-tree`, then
//      `git update-ref` from C to the new commit); a crash between the two leaves C without its line (the
//      next pass then finds the edit already applied and fails it). Its outcome line is `filed <key> as <target> at <sha>`. The undo of a failed edit filing puts
//      the target's request in the main checkout's index and working tree back to master's version instead of
//      removing it. An edit that changes nothing (the request already holds the title and body) commits
//      nothing: the draft goes to failed/ with that reason.
// Each outcome is one line: `filed <key> as <WI> at <sha>`, `failed <key>: <reason>`, or `waiting for lock`.
// Running as a Monitor, it prints a line only when it differs from the lines of the previous pass, so the
// dispatcher is woken once per waiting spell and once per outcome.
//
// Test seam, inert unless set: SDLC_REQUEST_FILER_TEST_FAIL_KEY=<key> makes the filing of that draft fail after
// `work-item new` (or `work-item new edit` and its message rewrite) has succeeded, before the commit is confirmed on master; when
// SDLC_REQUEST_FILER_TEST_REPORT=<file> is also set, { key, lockOwner } (the main-checkout lock's owner record
// at that moment) is written there first.

import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  acquireLock, listRequestDrafts, loadConfig, lockOwner, mainCheckout, readRequestDraft, releaseLock, repositoryRoot, requestDraftDirectory,
  SDLC_ROOT,
} from './sdlc-orchestrator-lib.mjs';

export const FILER_OWNER = 'sdlc-request-filer';
/** How long a draft that does not parse is left in accepted/ before it goes to failed/: it may still be written. */
export const SETTLE_MS = 60 * 1000;
const PRIMARY_BRANCH = 'master';
const PRIMARY_REF = `refs/heads/${PRIMARY_BRANCH}`;
const DEFAULT_INTERVAL_SECONDS = 15;
const MIN_INTERVAL_SECONDS = 2;

/** Git variables of the caller would point Git at another repository or index. */
function environment() {
  const result = { ...process.env };
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_PREFIX', 'GIT_OBJECT_DIRECTORY']) delete result[name];
  return result;
}

/** Git in `directory`; throws with Git's own message on failure. */
function git(directory, args, options = {}) {
  try {
    return execFileSync('git', ['-C', directory, ...args], {
      encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], env: { ...environment(), ...(options.env ?? {}) }, input: options.input, maxBuffer: 64 * 1024 * 1024,
    });
  } catch (error) {
    const detail = String(error?.stderr ?? '').trim().split('\n').filter(Boolean).at(-1) ?? error?.message ?? String(error);
    throw new Error(`git ${args[0]} failed: ${detail}`);
  }
}

function gitOptional(directory, args) {
  try {
    return git(directory, args).trim();
  } catch {
    return undefined;
  }
}

function oneLine(text) {
  return String(text).replace(/\s+/gu, ' ').trim();
}

/** Moves a draft to failed/<key>.md with its reason in failed/<key>.reason. */
function moveToFailed(root, path, key, reason) {
  const directory = requestDraftDirectory(root, 'failed');
  mkdirSync(directory, { recursive: true });
  renameSync(path, join(directory, `${key}.md`));
  writeFileSync(join(directory, `${key}.reason`), `${reason}\n`);
}

/** The newest commit on master with the whole line `Request-Draft: <key>`, as { commit, workItemId }, or undefined. */
function filedCommit(main, key) {
  const wanted = `Request-Draft: ${key}`;
  const log = git(main, ['log', '--fixed-strings', `--grep=${wanted}`, '--format=%H%x1f%s%x1f%B%x1e', PRIMARY_REF]);
  for (const record of log.split('\x1e')) {
    const [commit, subject, body] = record.replace(/^\n/u, '').split('\x1f');
    if (!commit || body === undefined) continue;
    if (!body.split('\n').some((line) => line.trimEnd() === wanted)) continue;
    return { commit, workItemId: /^(WI-[0-9]{4}): request(?:\(edit\))?:/u.exec(subject)?.[1] ?? 'an unknown work item' };
  }
  return undefined;
}

/** Why the main checkout cannot be filed into, or undefined when it is on master with no tracked changes. */
function checkoutProblem(main) {
  const branch = gitOptional(main, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  if (branch !== PRIMARY_BRANCH) {
    const hasMaster = gitOptional(main, ['rev-parse', '--verify', '--quiet', PRIMARY_REF]) !== undefined;
    if (!hasMaster) return `the primary branch is ${branch || 'not master'}, but sdlc work-item new commits only to master, so requests cannot be filed in this repository`;
    return `the main checkout ${main} is on ${branch ? `branch ${branch}` : 'a detached HEAD'}, not on the primary branch ${PRIMARY_BRANCH}`;
  }
  const changes = git(main, ['status', '--porcelain', '--untracked-files=no']).trim();
  if (changes.length > 0) return `the main checkout ${main} has staged or unstaged changes to tracked files: ${oneLine(changes)}`;
  return undefined;
}

/** The test seam: inert unless SDLC_REQUEST_FILER_TEST_FAIL_KEY names this draft. */
function testSeam(root, key) {
  if (process.env.SDLC_REQUEST_FILER_TEST_FAIL_KEY !== key) return;
  const report = process.env.SDLC_REQUEST_FILER_TEST_REPORT;
  if (report) writeFileSync(report, `${JSON.stringify({ key, lockOwner: lockOwner(root, 'main-checkout') })}\n`);
  throw new Error('failure injected by the test seam SDLC_REQUEST_FILER_TEST_FAIL_KEY');
}

/** Remove one request path from the main checkout's index and working tree, and its directory when empty. */
function removeRequest(main, requestPath) {
  gitOptional(main, ['rm', '--cached', '--quiet', '--ignore-unmatch', '--', requestPath]);
  const file = join(main, requestPath);
  rmSync(file, { force: true });
  try {
    rmdirSync(dirname(file));
  } catch {
    // not empty, or already gone
  }
}

/** Put one request path of the main checkout's index and working tree back to HEAD's version (the request is kept). */
function restoreRequest(main, requestPath) {
  gitOptional(main, ['checkout', '--quiet', 'HEAD', '--', requestPath]);
}

/**
 * The edit half of ownRequestCommit (WI-0243): `tip` is the commit `work-item new edit` makes for an edit `draft` on
 * `before` when it changes only the target's request, with the subject `<target>: request(edit): <title>`, the
 * title the draft gives (when it gives one) and the body it gives (when it gives one).
 */
function ownEditCommit(main, before, tip, draft) {
  const requestPath = requestPathOf(draft.workItem);
  const changes = git(main, ['diff-tree', '-r', '--no-renames', '--name-status', before, tip]).trim();
  if (changes !== `M\t${requestPath}`) return undefined;
  if (!git(main, ['log', '-1', '--format=%s', tip]).startsWith(`${draft.workItem}: request(edit): `)) return undefined;
  const text = git(main, ['show', `${tip}:${requestPath}`]);
  const closing = text.indexOf('\n---\n', 3);
  if (!text.startsWith('---\n') || closing < 0) return undefined;
  if (draft.body !== null && text.slice(closing + 5) !== `\n${draft.body}`) return undefined;
  if (draft.title !== null) {
    const header = process.getBuiltinModule('node:module').createRequire(import.meta.url)('yaml').parse(text.slice(4, closing));
    if (header === null || typeof header !== 'object' || header.title !== draft.title) return undefined;
  }
  return { requestPath };
}

/**
 * Whether `tip` is the request commit that `work-item new` (or `work-item new edit`, WI-0243) made for `draft` on
 * `before`, as { requestPath } or undefined. Another `work-item new` run on the same `before` allocates the same work-item id, so neither the
 * subject, the parent nor the path decide: the document the tip adds must be the one `work-item new` writes for the
 * draft (the front matter holds exactly its title, priority, `requestedBy` as `authoredBy` and `fromRepository`,
 * and the body follows unchanged). Anything that cannot be read or does not match is not shown.
 */
function ownRequestCommit(main, before, tip, draft) {
  if (draft === undefined) return undefined;
  try {
    if (gitOptional(main, ['rev-parse', '--verify', '--quiet', `${tip}^`]) !== before) return undefined;
    if (draft.workItem !== undefined) return ownEditCommit(main, before, tip, draft);
    const changes = git(main, ['diff-tree', '-r', '--no-renames', '--name-status', before, tip]).trim();
    const added = /^A\t(\.docs\/work-items\/(WI-[0-9]{4})\/work-item-request\.md)$/u.exec(changes);
    if (!added) return undefined;
    if (git(main, ['log', '-1', '--format=%s', tip]).trim() !== `${added[2]}: request: ${draft.title}`) return undefined;
    const text = git(main, ['show', `${tip}:${added[1]}`]);
    const closing = text.indexOf('\n---\n', 3);
    if (!text.startsWith('---\n') || closing < 0 || text.slice(closing + 5) !== `\n${draft.body}`) return undefined;
    // Loaded where it is used, as sdlc-orchestrator-lib.mjs does: the package sits in the sdlc checkout's node_modules.
    const header = process.getBuiltinModule('node:module').createRequire(import.meta.url)('yaml').parse(text.slice(4, closing));
    const expected = { title: draft.title, priority: draft.priority, authoredBy: draft.requestedBy, fromRepository: draft.fromRepository };
    const keys = header !== null && typeof header === 'object' ? Object.keys(header) : [];
    if (keys.length !== 4 || Object.entries(expected).some(([name, value]) => header[name] !== value)) return undefined;
    return { requestPath: added[1] };
  } catch {
    return undefined;
  }
}

/**
 * Undo a failed filing: when master holds one of this filing's commits, move it back to that commit's own parent
 * (compare-and-swap on the tip), so a commit the filer did not create is never dropped, and remove the
 * request from the main checkout (an edit filing restores it to master's version instead). When `work-item new` reported no commit, the tip is this filing's only when
 * ownRequestCommit shows it; any other tip is left where it is. Returns a note for the reason when master could not
 * be put back or was left at a commit that is not this filing's.
 */
function undoFiling(main, before, filing) {
  const tip = gitOptional(main, ['rev-parse', '--verify', '--quiet', PRIMARY_REF]);
  let note = '';
  let ours = [filing.rewritten, filing.requestCommit].filter(Boolean).includes(tip);
  if (!ours && tip !== undefined && tip !== before && filing.requestCommit === undefined) {
    // work-item new may have failed after committing; the tip is its request commit only when that is shown.
    const own = ownRequestCommit(main, before, tip, filing.draft);
    if (own !== undefined) {
      ours = true;
      filing.requestPath ??= own.requestPath;
    }
  }
  if (ours) {
    const parent = gitOptional(main, ['rev-parse', '--verify', '--quiet', `${tip}^`]);
    if (parent === undefined) {
      note = `; master could not be moved back from ${tip}: its parent cannot be read`;
    } else {
      try {
        git(main, ['update-ref', '-m', 'sdlc-request-filer: undo a failed filing', PRIMARY_REF, parent, tip]);
      } catch (error) {
        note = `; master could not be moved back from ${tip} to ${parent}: ${error.message}`;
      }
    }
  } else if (tip !== before) {
    note = `; master moved to ${tip} and was left there`;
  }
  if (filing.requestPath !== undefined && note === '') {
    if (filing.edit) restoreRequest(main, filing.requestPath);
    else removeRequest(main, filing.requestPath);
  }
  return note;
}

/** The request path of work item `workItemId`. */
function requestPathOf(workItemId) {
  return `.docs/work-items/${workItemId}/work-item-request.md`;
}

/**
 * Why `target` is not request-only on master, or undefined when it is: it has no request, it has a
 * work-item.json, or its planning branch exists. Reads committed objects and refs only.
 */
function editTargetProblem(main, target) {
  const causes = [];
  const onMaster = (path) => gitOptional(main, ['cat-file', '-e', `${PRIMARY_REF}:${path}`]) !== undefined;
  if (!onMaster(requestPathOf(target))) causes.push(`it has no ${requestPathOf(target)} on ${PRIMARY_BRANCH}`);
  if (onMaster(`.docs/work-items/${target}/work-item.json`)) causes.push(`it has a work-item.json on ${PRIMARY_BRANCH}, so only its planner changes its request`);
  if (gitOptional(main, ['rev-parse', '--verify', '--quiet', `refs/heads/${target}-planning`]) !== undefined) {
    causes.push(`its planning branch ${target}-planning exists`);
  }
  return causes.length === 0 ? undefined : `${target} is not a request-only work item: ${causes.join('; ')}`;
}

/**
 * The CLI arguments that file `draft`: a new request, which carries its `Request-Draft` line and the trailer as
 * message lines of its one commit (WI-0235), or an edit of its target's request, whose command takes no message
 * lines (its commit is replaced afterwards, in fileDraft).
 */
function filingArguments(draft, bodyFile, trailer) {
  const cli = join(SDLC_ROOT, 'bin', 'cli.js');
  if (draft.workItem === undefined) {
    return [cli, 'work-item', 'new', '--title', draft.title, '--authored-by', draft.requestedBy,
      '--from-repository', draft.fromRepository, '--request', bodyFile, '--priority', draft.priority,
      '--message-line', `Request-Draft: ${draft.key}`, ...(trailer ? ['--message-line', trailer] : []), '--json'];
  }
  return [cli, 'work-item', 'new', 'edit', '--work-item', draft.workItem, ...(draft.title === null ? [] : ['--title', draft.title]),
    ...(draft.body === null ? [] : ['--request', bodyFile]), '--json'];
}

/** File one valid draft (new or edit); returns its outcome line. Throws when the filing failed (after undoing it). */
function fileDraft(root, main, draft, trailer) {
  const before = git(main, ['rev-parse', '--verify', PRIMARY_REF]).trim();
  const edit = draft.workItem !== undefined;
  const command = edit ? 'work-item new edit' : 'work-item new';
  const filing = { draft, edit };
  if (edit) filing.requestPath = requestPathOf(draft.workItem);
  const temporary = mkdtempSync(join(tmpdir(), 'sdlc-request-filer-'));
  try {
    const bodyFile = join(temporary, 'request.md');
    writeFileSync(bodyFile, draft.body ?? '');
    const run = spawnSync(process.execPath, filingArguments(draft, bodyFile, trailer), { cwd: main, encoding: 'utf8', env: environment(), maxBuffer: 16 * 1024 * 1024 });
    if (run.error || run.status !== 0) {
      throw new Error(`sdlc ${command} failed: ${oneLine(run.stderr || run.stdout || run.error?.message || `exit ${run.status}`)}`);
    }
    let report;
    try {
      report = JSON.parse(run.stdout);
    } catch {
      throw new Error(`sdlc ${command} printed no JSON report: ${oneLine(run.stdout)}`);
    }
    if (edit && !report.commit) throw new Error(`the edit of ${draft.workItem} changes nothing: its request already has the title and body of the draft`);
    filing.requestCommit = report.commit;
    filing.requestPath = report.requestPath ?? filing.requestPath;
    const parent = gitOptional(main, ['rev-parse', '--verify', '--quiet', `${report.commit}^`]);
    if (parent !== before) throw new Error(`the request commit ${report.commit} is not on ${before}`);
    if (edit) {
      // `work-item new edit` has no message lines, so an edit's commit is replaced by one with the same tree, parent and author.
      const subject = git(main, ['log', '-1', '--format=%s', report.commit]).trim();
      const [name, email, date] = git(main, ['log', '-1', '--format=%an%x00%ae%x00%ad', '--date=raw', report.commit]).trim().split('\0');
      const message = `${subject}\n\nRequest-Draft: ${draft.key}\n${trailer ? `\n${trailer}\n` : ''}`;
      filing.rewritten = git(main, ['commit-tree', `${report.commit}^{tree}`, '-p', before, '-F', '-'], {
        input: message, env: { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_AUTHOR_DATE: date },
      }).trim();
      git(main, ['update-ref', '-m', `sdlc-request-filer: Request-Draft: ${draft.key}`, PRIMARY_REF, filing.rewritten, report.commit]);
    }
    const filed = filing.rewritten ?? report.commit;
    testSeam(root, draft.key);
    if (gitOptional(main, ['merge-base', '--is-ancestor', filed, PRIMARY_REF]) === undefined) {
      throw new Error(`the filing commit ${filed} is not on ${PRIMARY_BRANCH}`);
    }
    rmSync(draft.path, { force: true });
    return `filed ${draft.key} as ${report.workItemId} at ${filed}`;
  } catch (error) {
    const note = undoFiling(main, before, filing);
    throw new Error(`${oneLine(error?.message ?? error)}${note}`);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

/**
 * Moves every edit draft of requires-approval/ whose target is not request-only on master to failed/ (WI-0243),
 * and returns one `failed <key>: <reason>` line for each. It reads refs and committed objects only.
 */
function refuseEditsBeforeApproval(root) {
  const pending = requestDraftDirectory(root, 'requires-approval');
  const main = mainCheckout(root);
  if (pending === undefined || main === undefined) return [];
  const lines = [];
  for (const { key, path } of listRequestDrafts(pending)) {
    const draft = readRequestDraft(path);
    if (!draft.ok || draft.workItem === undefined) continue;
    const problem = editTargetProblem(main, draft.workItem);
    if (problem === undefined) continue;
    try {
      moveToFailed(root, path, key, problem);
    } catch (error) {
      lines.push(`failed ${key}: ${problem}; the draft could not be moved to failed/: ${oneLine(error?.message ?? error)}`);
      continue;
    }
    lines.push(`failed ${key}: ${problem}`);
  }
  return lines;
}

/** One filing pass over accepted/ of `root`'s main checkout; returns its outcome lines. */
export function filingPass(root, now = Date.now()) {
  const accepted = requestDraftDirectory(root, 'accepted');
  if (accepted === undefined) throw new Error(`no main checkout found for ${root}`);
  const lines = refuseEditsBeforeApproval(root);
  const valid = [];
  for (const { key, path } of listRequestDrafts(accepted)) {
    const draft = readRequestDraft(path);
    if (draft.ok) {
      valid.push({ ...draft, path });
      continue;
    }
    let modified;
    try {
      modified = statSync(path).mtimeMs;
    } catch {
      continue; // removed in the meantime
    }
    if (now - modified < SETTLE_MS) continue;
    moveToFailed(root, path, key, draft.reason);
    lines.push(`failed ${key}: ${draft.reason}`);
  }
  if (valid.length === 0) return lines;

  if (lockOwner(root, 'integrator') || lockOwner(root, 'main-checkout')) return [...lines, 'waiting for lock'];
  const taken = acquireLock(root, 'main-checkout', { owner: FILER_OWNER });
  if (!taken.acquired) return [...lines, 'waiting for lock'];
  try {
    if (lockOwner(root, 'integrator')) return [...lines, 'waiting for lock'];
    const main = mainCheckout(root);
    const problem = checkoutProblem(main);
    if (problem !== undefined) return [...lines, ...valid.map((draft) => `failed ${draft.key}: ${problem}`)];
    const trailer = loadConfig(root).commitTrailer;
    for (const draft of valid) {
      try {
        const filed = filedCommit(main, draft.key);
        if (filed !== undefined) {
          rmSync(draft.path, { force: true });
          lines.push(`filed ${draft.key} as ${filed.workItemId} at ${filed.commit}`);
          continue;
        }
        const problem = draft.workItem === undefined ? undefined : editTargetProblem(main, draft.workItem);
        if (problem !== undefined) throw new Error(problem);
        lines.push(fileDraft(root, main, draft, trailer));
      } catch (error) {
        const reason = oneLine(error?.message ?? error);
        try {
          moveToFailed(root, draft.path, draft.key, reason);
        } catch (moveError) {
          lines.push(`failed ${draft.key}: ${reason}; the draft could not be moved to failed/: ${oneLine(moveError?.message ?? moveError)}`);
          continue;
        }
        lines.push(`failed ${draft.key}: ${reason}`);
      }
    }
    return lines;
  } finally {
    releaseLock(root, 'main-checkout', { owner: FILER_OWNER });
  }
}

function option(argv, name) {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] : undefined;
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const argv = process.argv.slice(2);
  const start = option(argv, 'repository') ?? process.cwd();
  const root = repositoryRoot(start);
  if (!root) {
    console.error(`sdlc-request-filer: not inside a Git repository: ${start}`);
    process.exit(1);
  }
  if (argv.includes('--once')) {
    try {
      for (const line of filingPass(root)) console.log(line);
    } catch (error) {
      console.error(`sdlc-request-filer: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    }
  } else {
    const interval = Math.max(MIN_INTERVAL_SECONDS, Number(option(argv, 'interval') ?? DEFAULT_INTERVAL_SECONDS) || DEFAULT_INTERVAL_SECONDS) * 1000;
    let previous = new Set();
    const tick = () => {
      let lines;
      try {
        lines = filingPass(root);
      } catch (error) {
        lines = [`error: ${error instanceof Error ? error.message : String(error)}`];
      }
      for (const line of lines) if (!previous.has(line)) console.log(line);
      previous = new Set(lines);
    };
    tick();
    setInterval(tick, interval);
  }
}
