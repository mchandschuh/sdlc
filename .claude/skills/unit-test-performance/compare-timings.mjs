#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';

// The options and the help text stand together; tests/unit-test-performance-skill.test.ts holds them to each other.
const OPTIONS = new Set(['--reference', '--update', '--help']);
const HELP = `Usage: node compare-timings.mjs <report.json> [--reference <file>] [--update]

Compares the time of every test file in a vitest JSON report with the committed reference and names the test files that
jumped. Runs differ in machine load and worker count, so each file is compared with the typical factor of the whole run
(the median of new time / reference time over the files with a reference of at least 1 second).

Arguments:
  <report.json>       The report of a full run of any worker count, which this command writes:
                      yarn test --reporter=default --reporter=json --outputFile.json=<report.json>

Options:
  --reference <file>  The reference to read, and the file --update writes.
                      Default: reference-timings.tsv beside this script.
  --update            Write the times of the report to the reference file instead of comparing. Use a report of a full,
                      passing run with a single worker (--poolOptions.forks.maxForks=1
                      --poolOptions.forks.minForks=1). Writes no other file.
  --help              Print this help and write nothing.

A file is reported as
  SLOWER  when it took at least 2 times as long as the typical factor predicts, and the difference is at least 1 second
          with a single worker;
  NEW     when it is not in the reference and would take at least 5 seconds with a single worker.

Exit statuses:
  0  No test file is reported, the reference was written, or the help was printed.
  1  At least one test file is reported.
  2  An argument is wrong, a file cannot be read or written, or the report and the reference have too little in common.

Examples:
  node compare-timings.mjs .claude/.scratch/test-performance/new.json
  node compare-timings.mjs .claude/.scratch/test-performance/new.json --reference /tmp/earlier.tsv
  node compare-timings.mjs .claude/.scratch/test-performance/single-worker.json --update
`;

const JUMP_FACTOR = 2;
const JUMP_MS = 1000;
const NEW_FILE_MS = 5000;
const TYPICAL_MIN_MS = 1000;

class UsageError extends Error {}

function parseArguments(argv) {
  const options = { reference: resolve(import.meta.dirname, 'reference-timings.tsv'), update: false, help: false, report: undefined };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument.startsWith('-') && !OPTIONS.has(argument)) throw new UsageError(`unknown option ${argument}`);
    if (argument === '--help') options.help = true;
    else if (argument === '--update') options.update = true;
    else if (argument === '--reference') {
      options.reference = argv[index += 1];
      if (options.reference === undefined) throw new UsageError('--reference needs a file');
    } else if (options.report === undefined) options.report = argument;
    else throw new UsageError(`unexpected argument ${argument}`);
  }
  if (!options.help && options.report === undefined) throw new UsageError('the report is missing');
  return options;
}

/** Milliseconds by test file of a vitest JSON report, the paths taken from `tests/` on so that worktrees compare. */
function reportTimings(path) {
  const { testResults } = JSON.parse(readFileSync(path, 'utf8'));
  if (!Array.isArray(testResults)) throw new UsageError(`${path} is not a vitest JSON report`);
  return new Map(testResults.map(({ name, startTime, endTime }) => {
    const start = name.lastIndexOf('/tests/');
    return [start < 0 ? relative(process.cwd(), name) : name.slice(start + 1), Math.round(endTime - startTime)];
  }));
}

function referenceTimings(path) {
  return new Map(readFileSync(path, 'utf8').split('\n').filter((line) => line !== '' && !line.startsWith('#')).map((line) => {
    const [milliseconds, file] = line.split('\t');
    return [file, Number(milliseconds)];
  }));
}

const seconds = (milliseconds) => `${(milliseconds / 1000).toFixed(1)}s`;

function compare(reference, report) {
  const factors = [...report].filter(([file]) => reference.get(file) >= TYPICAL_MIN_MS).map(([file, ms]) => ms / reference.get(file)).sort((a, b) => a - b);
  if (factors.length === 0) throw new UsageError('the report holds no test file with a reference of at least 1 second');
  const typical = factors[Math.floor(factors.length / 2)];
  const total = (times) => [...times.values()].reduce((sum, ms) => sum + ms, 0);
  console.log(`${report.size} files ${seconds(total(report))}, reference ${reference.size} files ${seconds(total(reference))}, typical factor ${typical.toFixed(2)}`);
  let reported = 0;
  for (const [file, ms] of [...report].sort(([, a], [, b]) => b - a)) {
    const before = reference.get(file);
    if (before === undefined) {
      if (ms / typical < NEW_FILE_MS) continue;
      console.log(`NEW     ${seconds(ms)}, about ${seconds(ms / typical)} with a single worker  ${file}`);
    } else {
      const expected = before * typical;
      if (ms < expected * JUMP_FACTOR || ms - expected < JUMP_MS * typical) continue;
      console.log(`SLOWER  ${seconds(ms)}, expected ${seconds(expected)} (${(ms / expected).toFixed(1)} times)  ${file}`);
    }
    reported += 1;
  }
  if (reported === 0) console.log('no test file jumped');
  return reported === 0 ? 0 : 1;
}

try {
  const options = parseArguments(process.argv.slice(2));
  if (options.help) process.stdout.write(HELP);
  else if (options.update) {
    const lines = [...reportTimings(options.report)].sort(([a], [b]) => (a < b ? -1 : 1)).map(([file, ms]) => `${ms}\t${file}\n`);
    writeFileSync(options.reference, `# Milliseconds of each test file in a full run with a single worker; written by compare-timings.mjs --update.\n${lines.join('')}`);
  } else process.exitCode = compare(referenceTimings(options.reference), reportTimings(options.report));
} catch (error) {
  console.error(`compare-timings: ${error instanceof Error ? error.message : String(error)}${error instanceof UsageError ? '; see --help' : ''}`);
  process.exitCode = 2;
}
