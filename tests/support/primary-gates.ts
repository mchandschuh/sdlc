/**
 * Helpers for tests about the primary-branch gate result and the master-broken signal (WI-0273).
 *
 * The WI-0097 gate fixture of tests/claude-entry-dispatch.test.ts (gatesFixture, setGates, classifyWith, showGates,
 * stateSnapshot, commitOnMaster) is file-local there, and that file is not written. These are copies of it on top of
 * tests/support/claude-entry-dispatch.ts, with the helpers the verification tests add: committed gate scripts that
 * hold until released, merge commits on master, and waiting for the detached verifications a test started.
 */
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { classify, commitAll, fixture, git, ITEMS, preview, scripts, state, task, trackTemporaryDirectory, workItem, write } from './claude-entry-dispatch.js';

/** The work items the fixture has complete on their context branches: both reach stage `integrate`. */
export const W = 'WI-0007';
export const Z = 'WI-0009';

/** A held test may wait for several detached verifications, each of which runs gates in temporary checkouts. */
export const VERIFY_TEST_TIME_LIMIT_MS = 300_000;

const GATE_SCRIPTS: Record<string, string> = {
  'gates/ok.mjs': 'process.exit(0);\n',
  'gates/fail.mjs': [
    "console.error('FAILING-GATE-LAST-LINE');",
    'process.exit(7);',
    '',
  ].join('\n'),
  // Counts its runs in a file outside the repository, then exits with the given status.
  'gates/count.mjs': [
    "import { appendFileSync } from 'node:fs';",
    "appendFileSync(process.argv[2], 'run\\n');",
    'process.exit(Number(process.argv[3] ?? 0));',
    '',
  ].join('\n'),
  // Passes only while the committed flag file beside it reads "ok".
  'gates/flag.mjs': [
    "import { readFileSync } from 'node:fs';",
    "const flag = readFileSync(new URL('./flag.txt', import.meta.url), 'utf8').trim();",
    'process.exit(flag === \'ok\' ? 0 : 1);',
    '',
  ].join('\n'),
  'gates/flag.txt': 'ok\n',
  'gates/flag2.mjs': [
    "import { readFileSync } from 'node:fs';",
    "const flag = readFileSync(new URL('./flag2.txt', import.meta.url), 'utf8').trim();",
    'process.exit(flag === \'ok\' ? 0 : 1);',
    '',
  ].join('\n'),
  'gates/flag2.txt': 'ok\n',
  // `node gates/hold.mjs <prefix>`: writes <prefix>.start, then waits for <prefix>.release and exits 0.
  // It gives up after two minutes, or once its directory is gone, so a test that fails leaves nothing running.
  'gates/hold.mjs': [
    "import { existsSync, writeFileSync } from 'node:fs';",
    "import { dirname } from 'node:path';",
    'const [prefix] = process.argv.slice(2);',
    "writeFileSync(`${prefix}.start`, String(Date.now()));",
    'const deadline = Date.now() + 120_000;',
    'const timer = setInterval(() => {',
    '  if (!existsSync(dirname(prefix)) || Date.now() > deadline) process.exit(2);',
    "  if (existsSync(`${prefix}.release`)) process.exit(0);",
    '}, 20);',
    '',
  ].join('\n'),
  // `node gates/holdbad.mjs <prefix>`: passes at once while the committed gates/holdbad.txt reads "ok"; while it
  // reads "bad" it writes <prefix>.start, waits for <prefix>.release, and then fails.
  'gates/holdbad.mjs': [
    "import { existsSync, readFileSync, writeFileSync } from 'node:fs';",
    "import { dirname } from 'node:path';",
    "const flag = readFileSync(new URL('./holdbad.txt', import.meta.url), 'utf8').trim();",
    "if (flag === 'ok') process.exit(0);",
    'const [prefix] = process.argv.slice(2);',
    "writeFileSync(`${prefix}.start`, String(Date.now()));",
    'const deadline = Date.now() + 120_000;',
    'const timer = setInterval(() => {',
    '  if (!existsSync(dirname(prefix)) || Date.now() > deadline) process.exit(2);',
    "  if (existsSync(`${prefix}.release`)) process.exit(1);",
    '}, 20);',
    '',
  ].join('\n'),
  'gates/holdbad.txt': 'ok\n',
  // `node gates/status.mjs <file>`: exits with the status the file holds, so a test sets it outside the repository.
  'gates/status.mjs': [
    "import { readFileSync } from 'node:fs';",
    "process.exit(Number(readFileSync(process.argv[2], 'utf8').trim()));",
    '',
  ].join('\n'),
};

export const OK_GATE = 'node gates/ok.mjs';
export const FAIL_GATE = 'node gates/fail.mjs';
export const FLAG_GATE = 'node gates/flag.mjs';
export const FLAG2_GATE = 'node gates/flag2.mjs';

/** A gate that counts its runs in `counter` and exits with `status`. */
export function countingGate(counter: string, status = 0): string {
  return `node gates/count.mjs ${JSON.stringify(counter)} ${status}`;
}

/** A gate that holds until `<prefix>.release` exists. */
export function holdingGate(prefix: string): string {
  return `node gates/hold.mjs ${JSON.stringify(prefix)}`;
}

/** A gate that fails after it is released while the committed gates/holdbad.txt reads "bad", and passes at once otherwise. */
export function holdBadGate(prefix: string): string {
  return `node gates/holdbad.mjs ${JSON.stringify(prefix)}`;
}

/** A gate that exits with the status the file `statusFile` holds. */
export function statusGate(statusFile: string): string {
  return `node gates/status.mjs ${JSON.stringify(statusFile)}`;
}

/** The number of runs a counting gate recorded in `counter`. */
export async function runs(counter: string): Promise<number> {
  try {
    return (await readFile(counter, 'utf8')).split('\n').filter(Boolean).length;
  } catch {
    return 0;
  }
}

/**
 * The base fixture (its uncommitted draft stashed) with committed gate scripts on master and a second work item,
 * WI-0009, complete on its own context branch beside WI-0007. `effects` is a directory outside the repository where
 * the gates record their runs and wait for their releases.
 */
export async function gatesFixture(): Promise<{ root: string; effects: string }> {
  const root = await fixture();
  await git(root, ['stash', '--include-untracked', '--quiet']);
  const effects = trackTemporaryDirectory(await mkdtemp(join(tmpdir(), 'sdlc-primary-gates-effects-')));
  for (const [path, content] of Object.entries(GATE_SCRIPTS)) await write(root, path, content);
  await write(root, `${ITEMS}/${Z}/work-item.json`, workItem(Z, 'planned'));
  await write(root, `${ITEMS}/${Z}/steps/${Z}-20000000-implementation.yaml`, task('implementation', 'planned'));
  await write(root, `${ITEMS}/${Z}/steps/${Z}-30000000-review.yaml`, task('review', 'planned'));
  await commitAll(root, 'gate scripts and WI-0009 planned');
  await git(root, ['switch', '--quiet', '-c', `${Z}-branch`]);
  await write(root, `${ITEMS}/${Z}/work-item.json`, workItem(Z, 'complete'));
  await commitAll(root, `${Z} complete`);
  await git(root, ['switch', '--quiet', 'master']);
  return { root, effects };
}

export interface GateEntry {
  readonly command: string;
  readonly passed: boolean;
  readonly exitCode: number | null;
}

export interface GatesRecord {
  readonly branch: string;
  readonly commit: string;
  readonly passed: boolean;
  readonly gates: readonly GateEntry[];
}

export interface GatesShow {
  readonly branch: string;
  readonly tip: string;
  readonly current: boolean;
  readonly result: GatesRecord | null;
}

export interface Signal {
  readonly branch: string;
  readonly tip: string;
  readonly gates: readonly string[];
  readonly firstBadMerge: string | null;
}

export interface Check {
  readonly branch: string;
  readonly tip: string;
  readonly signal: Signal | null;
  readonly workItem: string | null;
  readonly admitted: boolean | null;
}

export interface Attention {
  readonly kind: string;
  readonly stage: string;
  readonly branch?: string;
  readonly commit?: string;
  readonly gates?: readonly string[];
  readonly firstBadMerge?: string | null;
  readonly reason: string;
}

export interface ClassifiedItem {
  readonly workItemId: string;
  readonly stage: string;
  readonly reason?: string;
}

export interface Started {
  readonly workItemId: string;
  readonly stage: string;
  readonly agent?: string;
}

export interface Classification {
  readonly locks: { readonly integrator: unknown };
  readonly claims: readonly unknown[];
  readonly attention: readonly Attention[];
  readonly items: readonly ClassifiedItem[];
  readonly start: readonly Started[];
}

export type Dispatched = Classification & { item(id: string): ClassifiedItem | undefined; failures: Attention[] };

/**
 * Write the gate list into the fixture's orchestrator configuration, where the state script reads it, and return the
 * same configuration (integrator cap 1) for classifyRepository.
 */
export async function setGates(root: string, gates: readonly string[], extra: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const { DEFAULT_CONFIG } = await import(join(scripts, 'sdlc-orchestrator-lib.mjs')) as { DEFAULT_CONFIG: { caps: Record<string, number> } & Record<string, unknown> };
  const config = { ...DEFAULT_CONFIG, caps: { ...DEFAULT_CONFIG.caps, integratorPerTarget: 1 }, gates, ...extra };
  await write(root, '.git/sdlc-orchestrator/config.json', `${JSON.stringify(config, null, 2)}\n`);
  return config;
}

export async function classifyWith(root: string, config: Record<string, unknown>): Promise<Dispatched> {
  const { classifyRepository } = await preview() as unknown as { classifyRepository(root: string, options: unknown): Classification };
  const result = classifyRepository(root, { config });
  return {
    ...result,
    item: (id) => result.items.find((entry) => entry.workItemId === id),
    failures: result.attention.filter((entry) => entry.kind === 'primary-gates-failed'),
  };
}

export async function primaryGates(root: string, args: readonly string[] = []): Promise<{ status: number; result: GatesRecord }> {
  const run = await state(root, ['primary-gates', ...args]);
  return { status: run.status, result: run.output as unknown as GatesRecord };
}

export async function showGates(root: string): Promise<{ status: number; show: GatesShow }> {
  const run = await state(root, ['primary-gates-show']);
  return { status: run.status, show: run.output as unknown as GatesShow };
}

/** `primary-gates-check`, with `--work-item` when `workItemId` is given. */
export async function checkGates(root: string, workItemId?: string, args: readonly string[] = []): Promise<{ status: number; check: Check }> {
  const run = await state(root, ['primary-gates-check', ...(workItemId === undefined ? [] : ['--work-item', workItemId]), ...args]);
  return { status: run.status, check: run.output as unknown as Check };
}

/** Every file of the fixture's orchestrator state directory with its content. */
export async function stateSnapshot(root: string, withEvents = true): Promise<Record<string, string>> {
  const directory = join(root, '.git', 'sdlc-orchestrator');
  const snapshot: Record<string, string> = {};
  let names: string[];
  try {
    names = (await readdir(directory, { recursive: true })).map(String).sort();
  } catch {
    return snapshot;
  }
  for (const name of names) {
    if (!withEvents && name === 'events.jsonl') continue;
    if ((await stat(join(directory, name))).isFile()) snapshot[name] = await readFile(join(directory, name), 'utf8');
  }
  return snapshot;
}

export async function commitOnMaster(root: string, path: string, content: string): Promise<string> {
  await write(root, path, content);
  await commitAll(root, `master changes ${path}`);
  return git(root, ['rev-parse', 'master']);
}

/** Lands a `--no-ff` merge commit on master whose side branch writes `files`; returns the merge commit. */
export async function landMerge(root: string, name: string, files: Readonly<Record<string, string>>): Promise<string> {
  await git(root, ['switch', '--quiet', '-c', name, 'master']);
  for (const [path, content] of Object.entries(files)) await write(root, path, content);
  await commitAll(root, `${name}: change`);
  await git(root, ['switch', '--quiet', 'master']);
  await git(root, ['merge', '--quiet', '--no-ff', '-m', `Merge ${name}`, name]);
  return git(root, ['rev-parse', 'master']);
}

/** The `primary-gates-verify` events of the fixture's event log that end a verification, in order. */
async function verificationEnds(root: string): Promise<Record<string, unknown>[]> {
  let text: string;
  try {
    text = await readFile(join(root, '.git', 'sdlc-orchestrator', 'events.jsonl'), 'utf8');
  } catch {
    return [];
  }
  return text.split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((event) => event.type === 'primary-gates-verify' && event.phase === 'end');
}

export async function sleep(ms: number): Promise<void> {
  await new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

/** Waits until `condition` holds; throws after `timeoutMs`. */
export async function waitFor(what: string, condition: () => Promise<boolean>, timeoutMs = 120_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
}

/** Waits until `count` verifications of the fixture have ended in all; returns their end events. */
export async function waitForVerifications(root: string, count: number): Promise<Record<string, unknown>[]> {
  await waitFor(`${count} verification(s) to end`, async () => (await verificationEnds(root)).length >= count);
  return verificationEnds(root);
}

/** Waits until the file `path` exists. */
export async function waitForFile(path: string): Promise<void> {
  await waitFor(path, async () => existsSync(path));
}

/** Releases a holding gate whose prefix is `prefix`. */
export async function releaseGate(prefix: string): Promise<void> {
  await writeFile(`${prefix}.release`, '');
}

/**
 * Starts a verification (`primary-gates-verify`) and waits for it to end. `ended` is the number of verifications
 * that have ended in the fixture before this one.
 */
export async function verifyAndWait(root: string, ended: number): Promise<{ status: number; ended: number }> {
  const run = await state(root, ['primary-gates-verify']);
  if (run.status !== 0) return { status: run.status, ended };
  await waitForVerifications(root, ended + 1);
  return { status: run.status, ended: ended + 1 };
}

/**
 * Merges M1 to M8 on top of a recorded passing result and returns them; the fourth sets the committed flag bad.
 * `primary-gates` has recorded its passing result for the commit master was at before.
 */
export async function eightMergesFourthBad(root: string): Promise<string[]> {
  const merges: string[] = [];
  for (let index = 1; index <= 8; index += 1) {
    merges.push(await landMerge(root, `m${index}`, { [`src/m${index}.txt`]: `${index}\n`, ...(index === 4 ? { 'gates/flag.txt': 'bad\n' } : {}) }));
  }
  return merges;
}

/** The orchestrator state directory of the fixture. */
export function stateDirectory(root: string): string {
  return join(root, '.git', 'sdlc-orchestrator');
}

/** A work item in stage `plan-integrate`: requested on master, accepted on its planning branch. */
export async function addPlanning(root: string, id: string): Promise<void> {
  await write(root, `${ITEMS}/${id}/work-item-request.md`, `---\ntitle: ${id} request\npriority: medium\n---\n\nA request.\n`);
  await commitAll(root, `${id}: request`);
  await git(root, ['switch', '--quiet', '-c', `${id}-planning`]);
  await write(root, `${ITEMS}/${id}/work-item.json`, workItem(id, 'planned', { priority: 'medium' }));
  await commitAll(root, `${id}: docs(planning): plan`);
  const commit = await git(root, ['rev-parse', 'HEAD']);
  await write(root, `${ITEMS}/${id}/strategy-review/round-1.json`, `${JSON.stringify({ workItemId: id, round: 1, commit, verdict: 'accept', findings: [] })}\n`);
  await commitAll(root, `${id}: docs(planning): strategy review round 1 (accept)`);
  await git(root, ['switch', '--quiet', 'master']);
}

export { classify, git, state };
