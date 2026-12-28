import { afterAll, describe, expect, it } from 'vitest';
import { basename, join } from 'node:path';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { workItemRecord } from '../support/build-bundle.js';
import { currentDocument, installBundle, removeTemporaryDirectories, writeCurrent } from '../support/sdlc-shim.js';
import { defineReferencedTestCases } from '../support/test-strategy-fixture.js';
import {
  addWorktree, cleanupWorlds, createConsumer, createRunnableCheckout, createWorld, git, install, installShim, shimRun, type Checkout, type RunResult, type World,
} from '../support/installer.js';

// WI-0367: the linked worktrees of a repository bound to a checkout. Every command runs through the shim of this checkout in a temporary
// HOME against a fixture checkout with a build of its own (tests/support/installer.ts). Nothing reads the user's HOME, ~/.sdlc or
// ~/.claude, the network or the repository's .docs data.

const TIME_LIMIT_MS = 600_000;
const ITEM = 'WI-0001';

afterAll(async () => {
  await cleanupWorlds();
  await removeTemporaryDirectories();
}, TIME_LIMIT_MS);

interface Box {
  readonly world: World;
  readonly checkout: Checkout;
  readonly home: string;
}

async function box(): Promise<Box> {
  const world = await createWorld();
  const checkout = await createRunnableCheckout(world);
  await installShim(world);
  return { world, checkout, home: join(world.home, '.sdlc') };
}

async function ok(world: World, cwd: string, args: readonly string[]): Promise<RunResult> {
  const result = await shimRun(world, cwd, args);
  expect(result.code, `${args.join(' ')}\n${result.stdout}${result.stderr}`).toBe(0);
  return result;
}

async function version(world: World, cwd: string): Promise<Record<string, unknown>> {
  return JSON.parse((await ok(world, cwd, ['version', '--json'])).stdout) as Record<string, unknown>;
}

async function commitAll(world: World, cwd: string, message: string): Promise<void> {
  await git(world, cwd, ['add', '--all']);
  await git(world, cwd, ['commit', '--quiet', '--no-verify', '-m', message]);
}

const UID = `${ITEM}-05000000`;
const VALIDATIONS = [['work-item', 'validate', '--work-item', ITEM, '--json'], ['task', 'validate', '--task', UID]];

/** A committed work item that validates, and worktrees of its context branch and its planning branch. */
async function workItemWorktrees(world: World, consumer: string): Promise<{ behind: string; planning: string }> {
  const directory = join(consumer, '.docs', 'work-items', ITEM);
  await mkdir(join(directory, 'steps'), { recursive: true });
  const record = workItemRecord(consumer, ITEM) as { objective: string; context: { mergeTarget: { branch: string } } };
  record.objective = `Proven by ${ITEM}#steps/strategy.yaml#test-case/${UID}_TC-ONE`;
  record.context.mergeTarget.branch = 'main';
  await writeFile(join(directory, 'work-item.json'), `${JSON.stringify(record, null, 2)}\n`);
  await defineReferencedTestCases(consumer, ITEM);
  await commitAll(world, consumer, 'a work item');
  const behind = await addWorktree(world, consumer, `worktrees-${basename(consumer)}/context`, `${ITEM}-fixture`);
  const planning = await addWorktree(world, consumer, `worktrees-${basename(consumer)}/planning`, `${ITEM}-planning`);
  return { behind, planning };
}

async function primaryMovesOn(world: World, consumer: string): Promise<void> {
  await writeFile(join(consumer, 'later.md'), 'later\n');
  await commitAll(world, consumer, 'the primary branch moves on');
}

/** Commit a property no schema allows into the work-item record and the task record of a working tree. */
async function addFindings(world: World, root: string): Promise<void> {
  const directory = join(root, '.docs', 'work-items', ITEM);
  const manifest = JSON.parse(await readFile(join(directory, 'work-item.json'), 'utf8')) as Record<string, unknown>;
  await writeFile(join(directory, 'work-item.json'), `${JSON.stringify({ ...manifest, unknownProperty: true }, null, 2)}\n`);
  const task = join(directory, 'steps', `${UID}-test-strategy.yaml`);
  await writeFile(task, `${await readFile(task, 'utf8')}unknownProperty: true\n`);
  await commitAll(world, root, 'findings');
}

async function validations(world: World, cwd: string): Promise<RunResult[]> {
  const results = [];
  for (const command of VALIDATIONS) results.push(await shimRun(world, cwd, command));
  return results;
}

const behindLines = (result: RunResult): string[] => result.stderr.split('\n').filter((line) => line.includes('is behind'));

describe('WI-0367 the worktrees of a bound repository', { timeout: TIME_LIMIT_MS }, () => {
  // SDLC-TEST-CASE: WI-0367-10000000_TC-WORKTREE-OWN-BINDING
  it('WI-0367-10000000_TC-WORKTREE-OWN-BINDING a worktree of a branch made before the bind commit reads its own binding until it takes the primary branch', async () => {
    const { world, checkout, home } = await box();
    const current = await installBundle(home, { variant: 'w' });
    await writeCurrent(home, currentDocument(current.id));
    const consumer = await createConsumer(world, 'consumer');
    const worktree = await addWorktree(world, consumer, 'worktrees/first', 'first');
    const planning = await addWorktree(world, consumer, 'worktrees/planning', `${ITEM}-planning`);
    await ok(world, consumer, ['bind', '--checkout', '../sdlc']);

    expect(await version(world, consumer)).toMatchObject({ kind: 'checkout', directory: checkout.source });
    for (const root of [worktree, planning]) expect(await version(world, root), root).toMatchObject({ kind: 'bundle', id: current.id, source: 'current' });

    await git(world, worktree, ['rebase', '--quiet', 'main']);
    await git(world, planning, ['merge', '--quiet', 'main']);
    for (const root of [worktree, planning]) expect(await version(world, root), root).toMatchObject({ kind: 'checkout', directory: checkout.source });
  });

  // SDLC-TEST-CASE: WI-0367-10000000_TC-BRANCH-BEHIND-LINE
  it('WI-0367-10000000_TC-BRANCH-BEHIND-LINE a validation with findings in a branch behind the primary branch names the fix', async () => {
    const { world, checkout } = await box();
    const consumer = await createConsumer(world, 'consumer');
    await ok(world, consumer, ['bind', '--checkout', '../sdlc']);
    const { behind, planning } = await workItemWorktrees(world, consumer);

    // Behind the primary branch with a work item that validates.
    await primaryMovesOn(world, consumer);
    for (const root of [behind, planning]) {
      for (const result of await validations(world, root)) {
        expect(result.code, `${root}\n${result.stdout}${result.stderr}`).toBe(0);
        expect(behindLines(result), root).toEqual([]);
      }
    }

    await addFindings(world, behind);
    await addFindings(world, planning);
    const inBehind = await validations(world, behind);
    const inPlanning = await validations(world, planning);
    await git(world, behind, ['rebase', '--quiet', 'main']);
    const rebased = await validations(world, behind);
    // The planning branch takes the primary branch by a merge, after which it gets no line either.
    await git(world, planning, ['merge', '--quiet', '--no-edit', 'main']);
    const merged = await validations(world, planning);

    const normalized = (result: RunResult, root: string): { code: number | null; stdout: string } => ({
      code: result.code,
      // The working tree, the temporary directory of a run and the branch name of the planning worktree are the only differences.
      stdout: result.stdout.replaceAll(root, '<root>').replace(/sdlc-work-item-validation-[A-Za-z0-9]+/gu, 'sdlc-work-item-validation-x')
        .replaceAll(`${ITEM}-planning`, `${ITEM}-fixture`),
    });
    for (const [index, command] of VALIDATIONS.entries()) {
      const name = command.slice(0, 2).join(' ');
      expect(rebased[index]!.code, name).not.toBe(0);
      expect(behindLines(rebased[index]!), name).toEqual([]);
      expect(behindLines(merged[index]!), name).toEqual([]);
      for (const [where, root, results, fix] of [['behind', behind, inBehind, 'git rebase main'], ['planning', planning, inPlanning, 'git merge main']] as const) {
        const result = results[index]!;
        expect(normalized(result, root), `${name} ${where}`).toEqual(normalized(rebased[index]!, behind));
        expect(behindLines(result), `${name} ${where}: ${result.stderr}`).toHaveLength(1);
        expect(behindLines(result)[0], `${name} ${where}`).toContain(fix);
      }
      expect(behindLines(inPlanning[index]!)[0]).not.toContain('rebase');
    }

    // The same behind state with findings in a repository bound to a bundle, which an installed bundle validates.
    const bundled = await createConsumer(world, 'bundle-bound');
    const installation = await install(world, checkout, { cwd: bundled, args: ['--bind'] });
    expect(installation.code, installation.stderr).toBe(0);
    const inBundle = await workItemWorktrees(world, bundled);
    await primaryMovesOn(world, bundled);
    await addFindings(world, inBundle.behind);
    expect(await version(world, inBundle.behind)).toMatchObject({ kind: 'bundle' });
    for (const result of await validations(world, inBundle.behind)) {
      expect(result.code, result.stderr).not.toBe(0);
      expect(behindLines(result), result.stderr).toEqual([]);
    }
  });
});
