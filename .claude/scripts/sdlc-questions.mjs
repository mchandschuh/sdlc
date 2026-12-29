#!/usr/bin/env node
// Polls the human-questions inbox of every repository registered on this machine, shows the open questions as one
// prioritized list, and records the operator's answers.
//
// Usage: node <sdlc>/.claude/scripts/sdlc-questions.mjs [--interval <seconds>]
//
//   --interval  Read every repository again every <seconds> seconds (default 60) and print the list when it changed.
//
// At the list, enter the number of a question to show it, an empty line to poll again, or q to quit; the end of the
// input quits too. At a shown question, enter the id of an option to answer with it, an empty line to go back, or any
// other line as a free-text answer, which is recorded only after y on the next line.
//
// The repositories are those `sdlc repository list` reports, a main checkout and its linked worktrees counted once. A
// repository whose main checkout holds .sdlc/binding.json is read and answered through the shim <sdlc home>/bin/sdlc.mjs,
// which runs what the repository is bound to; every other repository with the CLI of the sdlc that holds this script.
// It writes nothing itself: `sdlc question answer` records each answer.

import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

const CLI = join(resolve(import.meta.dirname, '..', '..'), 'bin', 'cli.js');
const SDLC_HOME = resolve(process.env.SDLC_HOME || join(homedir(), '.sdlc'));
const SHIM = join(SDLC_HOME, 'bin', 'sdlc.mjs');
const PRIORITIES = ['urgent', 'high', 'medium', 'low', 'nit'];
const USAGE = 'usage: node sdlc-questions.mjs [--interval <seconds>]';
const LIST_PROMPT = 'Enter the number of a question, an empty line to poll again, or q to quit.';
const CONFIRM_PROMPT = 'Enter y to record that line as a free-text answer; any other line records nothing.';

// The environment of every child process. Git variables that name a repository (set, for example, for a Git hook or
// alias that starts this script) would make every repository read as that one.
const environment = { ...process.env, ...(process.env.SDLC_HOME ? { SDLC_HOME } : {}) };
for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_NAMESPACE']) delete environment[name];

/** A failure that ends the script: one line on standard error, exit status 1. */
class Fatal extends Error {}

function parseInterval(args) {
  let seconds = 60;
  for (let index = 0; index < args.length; index += 2) {
    if (args[index] !== '--interval') throw new Fatal(`unknown option ${JSON.stringify(args[index])}; ${USAGE}`);
    const value = args[index + 1] ?? '';
    if (!/^[0-9]+$/u.test(value) || Number(value) === 0) throw new Fatal(`--interval must be a positive integer, not ${JSON.stringify(value)}; ${USAGE}`);
    seconds = Number(value);
  }
  return seconds;
}

function print(text) {
  process.stdout.write(`${text}\n`);
}

function oneLine(text) {
  return text.split(/[\r\n]+/u).map((line) => line.trim()).filter(Boolean).join(' ');
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function execute(program, args, cwd) {
  const { status, signal, stdout, stderr, error } = spawnSync(program, args, { cwd, env: environment, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return { status, stdout: stdout ?? '', stderr: stderr ?? '', failure: error?.message ?? `it ended with ${signal ?? `status ${status}`}` };
}

/** Why a command failed, in one line. */
function reasonOf(run) {
  return oneLine(run.stderr) || oneLine(run.stdout) || run.failure;
}

/** The registered roots, as `sdlc repository list` reports them. */
function registeredRoots() {
  const run = execute(process.execPath, [CLI, 'repository', 'list', '--json']);
  const report = run.status === 0 ? parseJson(run.stdout) : undefined;
  if (!Array.isArray(report?.repositories)) throw new Fatal(`cannot list the registered repositories: ${reasonOf(run)}`);
  return report.repositories.map((repository) => repository.root);
}

/** The repository of a registered root: its Git common directory and its main checkout, or why it cannot be read. */
function locate(root) {
  if (!existsSync(root)) return { problem: 'the registered root does not exist' };
  const git = (...args) => execute('git', ['-C', root, ...args]);
  const common = git('rev-parse', '--path-format=absolute', '--git-common-dir');
  if (common.status !== 0) return { problem: reasonOf(common) };
  const listed = git('worktree', 'list', '--porcelain').stdout.split('\n').find((line) => line.startsWith('worktree '));
  let checkout = listed?.slice('worktree '.length);
  // A bare repository and a submodule list a Git directory first, not a checkout.
  if (checkout === undefined || !existsSync(join(checkout, '.git'))) {
    const top = git('rev-parse', '--show-toplevel');
    if (top.status !== 0) return { problem: reasonOf(top) };
    checkout = top.stdout.trim();
  }
  return { common: realpathSync(common.stdout.trim()), checkout };
}

/** Runs `sdlc question <args>` in the main checkout `checkout`: through the shim when the repository is bound. */
function question(checkout, args) {
  const bound = existsSync(join(checkout, '.sdlc', 'binding.json'));
  if (bound && !existsSync(SHIM)) {
    const stderr = `it is bound (.sdlc/binding.json) and the shim ${SHIM} does not exist; run sdlc's scripts/install.mjs to install it.\n`;
    return { status: 1, stdout: '', stderr };
  }
  return execute(process.execPath, [bound ? SHIM : CLI, 'question', ...args], checkout);
}

/**
 * The arguments that give `question answer` the line as it is: it reads a separate value that begins with a hyphen as
 * options, and it removes the quotes around a value written as `--text=<value>`.
 */
function textArguments(line) {
  return line.startsWith('-') ? [`--text=${line}`] : ['--text', line];
}

function compareText(left, right) {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

/** Priority (urgent first), then asked-at time (earliest first), then repository name, then question id. */
function compareQuestions(left, right) {
  return PRIORITIES.indexOf(left.origin.priority) - PRIORITIES.indexOf(right.origin.priority)
    || Date.parse(left.origin.askedAt) - Date.parse(right.origin.askedAt)
    || compareText(left.repository, right.repository)
    || Number(left.questionId.slice(3)) - Number(right.questionId.slice(3))
    || compareText(left.questionId, right.questionId)
    || compareText(left.checkout, right.checkout);
}

/** Reads every registered repository once: the open questions in list order, and the text that shows them. */
function poll() {
  const problems = [];
  const questions = [];
  const seen = new Set();
  for (const root of registeredRoots()) {
    const { problem, common, checkout } = locate(root);
    if (problem !== undefined) {
      problems.push(`${root}: cannot read its questions: ${problem}`);
      continue;
    }
    if (seen.has(common)) continue;
    seen.add(common);
    const repository = basename(checkout);
    // The command exits 1 for an inbox with findings, and still reports the valid questions.
    const run = question(checkout, ['list', '--state', 'open', '--json']);
    const report = parseJson(run.stdout);
    if (!Array.isArray(report?.questions)) {
      problems.push(`${repository}: cannot read its questions: ${reasonOf(run)}`);
      continue;
    }
    for (const finding of report.findings) problems.push(`${repository}: ${oneLine(finding)}`);
    for (const open of report.questions) questions.push({ ...open, repository, checkout });
  }
  questions.sort(compareQuestions);
  const lines = [...problems, questions.length === 0 ? 'No open questions.' : 'Open questions:'];
  questions.forEach((open, index) => {
    const blocks = open.blocks.length === 0 ? 'blocks nothing' : `blocks ${open.blocks.join(', ')}`;
    lines.push(`${index + 1}. ${open.repository}  ${open.questionId}  ${open.origin.priority}  ${open.origin.workItemId ?? '-'}  ${blocks}`);
    lines.push(`   ${open.title}`);
  });
  return { text: lines.join('\n'), questions };
}

/** Runs the session until `q`, the end of the input, or a failure that ends the script. */
function operate(seconds) {
  // The list printed last: a number names a question of this one.
  let printed = { text: undefined, questions: [] };
  // The shown question that waits for an answer line, and the free text that waits for its confirmation.
  let selected;
  let reader;
  let timer;
  let ended = false;

  const prompt = () => {
    if (selected === undefined) print(LIST_PROMPT);
    else if (selected.freeText !== undefined) print(CONFIRM_PROMPT);
    else {
      const { repository, checkout, questionId } = selected.question;
      print(`Answer ${questionId} of ${repository} (${checkout}): an option id (${selected.options.join(', ')}), free text, or an empty line to go back.`);
    }
  };

  const refresh = (always) => {
    const view = poll();
    if (!always && view.text === printed.text) return;
    printed = view;
    print(`\n${view.text}`);
    prompt();
  };

  const relay = (run) => {
    process.stdout.write(run.stdout);
    process.stderr.write(run.stderr);
  };

  const quit = () => {
    if (ended) return;
    ended = true;
    clearTimeout(timer);
    reader?.close();
    process.stdin.destroy();
  };

  const select = (number) => {
    const chosen = printed.questions[number - 1];
    if (chosen === undefined) {
      print(`There is no question ${number} in the list.`);
      return;
    }
    const args = ['show', '--question', chosen.questionId];
    const shown = question(chosen.checkout, args);
    const detail = shown.status === 0 ? question(chosen.checkout, [...args, '--json']) : shown;
    const options = parseJson(detail.stdout)?.question?.options;
    if (!Array.isArray(options)) {
      relay(detail);
      return;
    }
    print('');
    relay(shown);
    selected = { question: chosen, options: options.map((option) => option.id) };
    prompt();
  };

  const answer = (answered, how) => {
    selected = undefined;
    relay(question(answered.checkout, ['answer', '--question', answered.questionId, ...how]));
    refresh(true);
  };

  const goBack = () => {
    selected = undefined;
    refresh(true);
  };

  const handle = (line) => {
    const word = line.trim();
    if (selected?.freeText !== undefined) {
      if (word === 'y') answer(selected.question, textArguments(selected.freeText));
      else if (word === 'q') quit();
      else {
        print('Not recorded.');
        goBack();
      }
    } else if (selected !== undefined) {
      if (word === '') goBack();
      else if (selected.options.includes(word)) answer(selected.question, ['--option', word]);
      else {
        selected.freeText = line;
        prompt();
      }
    } else if (word === 'q') quit();
    else if (word === '') refresh(true);
    else if (/^[0-9]+$/u.test(word)) select(Number(word));
    else print(LIST_PROMPT);
  };

  const guarded = (work) => {
    if (ended) return;
    try {
      work();
    } catch (error) {
      if (!(error instanceof Fatal)) throw error;
      report(error);
      quit();
    }
  };

  const schedule = () => {
    // setTimeout runs a longer delay than this at once.
    timer = setTimeout(() => {
      guarded(() => refresh(false));
      if (!ended) schedule();
    }, Math.min(seconds * 1000, 2 ** 31 - 1));
  };

  guarded(() => refresh(true));
  if (ended) return;
  reader = createInterface({ input: process.stdin, crlfDelay: Infinity });
  reader.on('line', (line) => guarded(() => handle(line)));
  reader.on('close', quit);
  schedule();
}

function report(error) {
  process.stderr.write(`sdlc-questions: ${error.message}\n`);
  process.exitCode = 1;
}

try {
  operate(parseInterval(process.argv.slice(2)));
} catch (error) {
  if (!(error instanceof Fatal)) throw error;
  report(error);
}
