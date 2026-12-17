---
name: unit-test-performance
description: How to keep the unit tests of the sdlc repository fast, and how to notice, find and report a sudden jump in their run time. Use when writing, changing or reviewing a test, a test fixture or code that tests run often; after any full test run; and when the suite or a test file has become slower.
---

# Unit test performance

Every gate, review and integration runs the whole suite, so a second added to it is paid many times a day. Keep new tests
cheap, check the times of every full run, and report a jump even when you did not cause it.

Run time never justifies a weaker test. Keep what a test proves: its assertions, its `SDLC-TEST-CASE` markers, and a real
process where the process itself is what is tested.

## What costs time here

Measured in December 2026 on WSL2 with Node 24 and `/tmp` in memory. The ratios matter, not the exact values.

| Step | Time |
| --- | --- |
| Start Node with nothing to run | 13 ms |
| Start `bin/cli.js` with a command | 65 to 100 ms |
| `work-item validate` of a small fixture, in its own process | about 450 ms |
| `install.mjs` in a fixture (builds and installs a bundle) | about 400 ms, about 700 ms with `--bind` |
| Put a saved installation back (`savedWorld`) | 37 ms |
| A Git command, started from a test worker | 2 ms or more, growing with the memory the worker uses |
| Copy a small fixture repository with `cpSync` | 0.4 ms |

Most of the time goes to starting processes and repeating the same setup, hardly any to assertions.

## Writing a test

1. **Call the function, not the program.** Use the exported core function, `runCliCommand` of `tests/support/in-process.ts`
   for `bin/cli.js <args>`, or `runStateCommand` of `tests/support/orchestrator-state.ts` for the state script: they take the
   same arguments, variables and working directory and return the status and the output. Start a real process only when the
   process is what the test proves: its exit, signals, standard input, the launcher, a hook, several processes at once, or a
   program other than this checkout's, such as an installed bundle.
2. **Build a fixture once.** Wrap a fixture repository that several tests use in `repositoryTemplate` of
   `tests/support/repository-template.ts`: it is built once and copied for each test. Wrap an installation that tests only
   start from in `savedWorld` of `tests/support/installer.ts`: it is put back, unchanged, before each test. Run the real
   setup again only in the test that checks the setup itself.
3. **Share what is only read.** Build a bundle or a checkout in `beforeAll` when no test changes it.
4. **Wait for a condition, never for a fixed time.** To show that something does *not* happen, first wait until it could
   have happened, then watch briefly (`watchWaiting` in `tests/orchestrator-gate-run.test.ts`).
5. **Handle many small files synchronously** (`readFileSync`, `lstatSync`). For a home of some thousand files this was 6 to 9
   times as fast as one awaited call after the other.
6. **Put only what is needed into a fixture.** Every extra file is copied, hashed, listed and deleted again.
7. **Do not raise a time limit to make a slow test pass** before you know why it is slow.

More parallel workers are no saving: what counts is the time with a single worker. `vitest.config.ts` limits a run to two
workers, because several agents run the suite on one machine at the same time. Do not raise the limit in a gate.

## Writing code that tests and hooks run often

- Do not start a Node process to call a function that can be imported.
- Do not parse, compile or scan the same input twice in one process. Key a cache by the content itself, or check a
  fingerprint before each use, and test that a change is seen: a stale cache is worse than a slow one.
- Load a large dependency only in the command that needs it.

## Looking out for jumps

Write a report with every full run you do anyway, and compare it. It costs no second run:

```bash
mkdir -p .claude/.scratch/test-performance
yarn test --reporter=default --reporter=json --outputFile.json=.claude/.scratch/test-performance/new.json
node .claude/skills/unit-test-performance/compare-timings.mjs .claude/.scratch/test-performance/new.json
```

The script compares each test file with `reference-timings.tsv` in this directory and allows for a busier machine or another
number of workers. It names files that took twice as long as expected and slow new files, and exits 1 when there is one
(`--help` has the rules). A change that slows every file equally shows only as a higher typical factor, so look at that too.
A jump is not a failed gate, but it is a finding.

When a file is named:

1. Run it alone, twice: `npx vitest run --poolOptions.forks.maxForks=1 --poolOptions.forks.minForks=1 <file>`.
   Compare with its line in `reference-timings.tsv`. When the time is back to normal, the machine was busy.
2. When it stays slow, find the commit: run the file at the merge base in a separate worktree (run `yarn build` there), and
   at commits in between if needed.
3. Find the cause (next section), and fix it when your work item introduced it.
4. Otherwise report it in your findings or your final report: the file, both times, the commit if you know it, and how you
   measured. Do not leave it out because all tests pass.

Several slower files that your change does not touch point at shared code or a shared fixture.

After a deliberate change of the times, write the reference again from a full, passing run with a single worker, with
`--update`, and say in the commit why the times changed. Never update it to silence a jump you cannot explain.

## Finding the cause

Measure before you change anything: plausible explanations were wrong more than once here.

- The JSON report holds the time of every test (`assertionResults[].duration`).
- Profile the test worker: `npx vitest run --poolOptions.forks.maxForks=1 --poolOptions.forks.minForks=1
  --poolOptions.forks.execArgv=--cpu-prof --poolOptions.forks.execArgv=--cpu-prof-dir=<directory> <file>`. Much `(idle)` time means waiting for a child process or a
  timer; much `spawn` or `spawnSync` means too many processes.
- Profile a Node child: add `--cpu-prof --cpu-prof-dir=<directory>` to the `NODE_OPTIONS` of the environment the test gives it.
- After a change in `src/`, run `yarn build` first: many tests run the compiled `dist/`.

Then make one change at a time and state the time before and after in the commit. For a shortened wait or a new cache, show
that the test still fails when the behaviour it protects is broken.
