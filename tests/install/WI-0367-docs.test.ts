import { afterAll, describe, expect, it } from 'vitest';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { removeTemporaryDirectories } from '../support/sdlc-shim.js';
import {
  cleanupWorlds, createConsumer, createRunnableCheckout, createWorld, environment, install, installShim, packageRoot, run, shimRun,
  type RunResult,
} from '../support/installer.js';

// WI-0367: the help of the commands and the documentation of the checkout binding. The help runs are in a temporary HOME against a
// fixture checkout with a build of its own (tests/support/installer.ts); the documentation tests read README.md and SKILL.md of this
// checkout only. Nothing reads the user's HOME, ~/.sdlc or ~/.claude, the network or the repository's .docs data.

const TIME_LIMIT_MS = 600_000;
const README_PATH = join(packageRoot, 'README.md');
const SKILL_PATH = join(packageRoot, 'SKILL.md');

afterAll(async () => {
  await cleanupWorlds();
  await removeTemporaryDirectories();
}, TIME_LIMIT_MS);

interface Section {
  readonly level: number;
  readonly title: string;
  readonly lines: readonly string[];
}

/** The headings of a document outside fenced blocks, each with its lines up to the next heading of its level or above. */
function sections(text: string): Section[] {
  const lines = text.split('\n');
  const found: { level: number; title: string; start: number }[] = [];
  let fenced = false;
  lines.forEach((line, index) => {
    if (/^\s*```/u.test(line)) fenced = !fenced;
    const match = fenced ? null : /^(#{1,6})\s+(.+?)\s*$/u.exec(line);
    if (match !== null) found.push({ level: match[1]!.length, title: match[2]!, start: index });
  });
  return found.map((entry, index) => {
    const next = found.slice(index + 1).find((candidate) => candidate.level <= entry.level);
    return { level: entry.level, title: entry.title, lines: lines.slice(entry.start, next?.start ?? lines.length) };
  });
}

function section(text: string, title: string): string {
  const found = sections(text).find((entry) => entry.level === 2 && entry.title === title);
  if (found === undefined) throw new Error(`no level-two heading "${title}"`);
  return found.lines.join('\n');
}

/** A text with its line breaks read as spaces. */
const joined = (text: string): string => text.replace(/\s+/gu, ' ');

function helped(result: RunResult, what: string): string {
  expect(result.code, `${what}: ${result.stderr}`).toBe(0);
  return result.stdout;
}

describe('WI-0367 help', { timeout: TIME_LIMIT_MS }, () => {
  // SDLC-TEST-CASE: WI-0367-10000000_TC-HELP-VERSION-AND-ROOT
  it('WI-0367-10000000_TC-HELP-VERSION-AND-ROOT sdlc --help lists version and says what chooses it, and version --help answers everywhere', async () => {
    const world = await createWorld();
    const checkout = await createRunnableCheckout(world);
    await installShim(world);
    const bundled = await createConsumer(world, 'bundled');
    const installed = await install(world, checkout, { cwd: bundled, args: ['--bind'] });
    expect(installed.code, installed.stderr).toBe(0);
    const bound = await createConsumer(world, 'bound');
    expect((await shimRun(world, bound, ['bind', '--checkout', '../sdlc'])).code).toBe(0);

    for (const root of [bundled, bound]) {
      const help = helped(await shimRun(world, root, ['--help']), root);
      expect(help, root).toMatch(/^\s+sdlc version\b/mu);
      const statement = joined(help).split(/(?<=\.) /u).find((sentence) => sentence.includes('.sdlc/binding.json'));
      expect(statement, help).toBeDefined();
      expect(statement!).toContain('sdlc use');
      expect(statement!).toMatch(/chosen|chooses/u);
    }
    const runs: [string, Promise<RunResult>][] = [
      ['bundle-bound', shimRun(world, bundled, ['version', '--help'])],
      ['checkout-bound', shimRun(world, bound, ['version', '--help'])],
      ['direct', run(process.execPath, [join(checkout.source, 'bin', 'cli.js'), 'version', '--help'], checkout.source, environment(world))],
    ];
    for (const [name, pending] of runs) {
      const result = await pending;
      const help = helped(result, name);
      expect(result.stderr, name).toBe('');
      for (const part of ['Usage: sdlc version', '--json', 'cli-version/v2']) expect(help, name).toContain(part);
      expect(help, name).toMatch(/^Exit status/mu);
    }
  });

  // SDLC-TEST-CASE: WI-0367-10000000_TC-HELP-BIND-AND-USE
  it('WI-0367-10000000_TC-HELP-BIND-AND-USE the help of bind and use carries the statements of the checkout binding', async () => {
    const world = await createWorld();
    const checkout = await createRunnableCheckout(world);
    const help = async (command: string): Promise<string> => joined(helped(
      await run(process.execPath, [join(checkout.source, 'bin', 'cli.js'), command, '--help'], checkout.source, environment(world)),
      command,
    ));
    const bind = await help('bind');
    expect(bind).toContain('--checkout [<directory>]');
    expect(bind).toContain('--no-commit');
    expect(bind).toMatch(/No `sdlc use` is needed after a bind/u);
    expect(await help('use')).toMatch(/`sdlc use` does not affect bound repositories/u);
  });
});

describe('WI-0367 documentation', () => {
  // SDLC-TEST-CASE: WI-0367-10000000_TC-DOCS-WHICH-VERSION-RUNS
  it('WI-0367-10000000_TC-DOCS-WHICH-VERSION-RUNS README.md says near the top, in a short linked section, which command runs which code', async () => {
    const text = await readFile(README_PATH, 'utf8');
    const second = sections(text).filter((entry) => entry.level === 2);
    expect(second[0]!.title).toBe('Quick start');
    const titles = second.map((entry) => entry.title);
    expect(titles).toContain('Which version runs?');
    expect(titles.indexOf('Which version runs?')).toBeLessThan(titles.indexOf('The installed model'));
    const body = section(text, 'Which version runs?');
    expect(body.trimEnd().split('\n').length).toBeLessThanOrEqual(40);
    expect(section(text, 'Task index')).toContain('](#which-version-runs)');
    for (const part of ['.sdlc/binding.json', 'sdlc bind --checkout', 'sdlc use', 'node ./bin/cli.js']) expect(body, part).toContain(part);
    const sentence = joined(body).split(/(?<=\.) /u).find((candidate) => candidate.includes('node ./bin/cli.js'))!;
    expect(sentence).toMatch(/worktree's own code/u);
    expect(sentence).toMatch(/\btests\b.*\bgates\b.*worktree's own code/u);
  });

  // SDLC-TEST-CASE: WI-0367-10000000_TC-DOCS-STATEMENTS-CORRECTED
  it('WI-0367-10000000_TC-DOCS-STATEMENTS-CORRECTED README.md and SKILL.md drop the outdated statements and describe the checkout binding', async () => {
    const readme = await readFile(README_PATH, 'utf8');
    const skill = await readFile(SKILL_PATH, 'utf8');
    for (const outdated of ['a later item of the installer series installs', 'never resolves into an sdlc source checkout']) {
      expect(joined(readme), outdated).not.toContain(outdated);
    }
    for (const outdated of ['never resolves into a checkout', 'is committed there']) expect(joined(skill), outdated).not.toContain(outdated);
    for (const [name, text] of [['README.md', readme], ['SKILL.md', skill]] as const) {
      expect(joined(text).match(/never bound(?! to a bundle)/gu), name).toBeNull();
    }
    expect(section(readme, 'Developing sdlc itself')).toContain('sdlc bind --checkout');
    expect(skill).toContain('sdlc bind --checkout');
    const behind = section(readme, 'Version-independent shim').split('\n- ').find((item) => /\bbehind\b/u.test(item));
    expect(behind, 'README.md describes the branch-behind line').toBeDefined();
    for (const part of [
      'sdlc work-item validate', 'sdlc task validate', 'standard error', 'git rebase <primary>', 'git merge <primary>', '<ID>-planning',
      'Standard output and the exit status do not change',
    ]) expect(joined(behind!), part).toContain(part);
  });

  // SDLC-TEST-CASE: WI-0367-10000000_TC-DOCS-ORDER-OF-CHANGE
  it('WI-0367-10000000_TC-DOCS-ORDER-OF-CHANGE README.md binds the sdlc repository to itself after the build and the shim', async () => {
    const development = section(await readFile(README_PATH, 'utf8'), 'Developing sdlc itself');
    const start = development.indexOf('**Binding the repository to itself.**');
    expect(start).toBeGreaterThanOrEqual(0);
    // The paragraph that introduces the steps, then the numbered list up to its blank line.
    const [introduction, list] = development.slice(start).split('\n\n') as [string, string];
    const steps = list.split('\n').filter((line) => /^\d+\. /u.test(line));
    const block = `${introduction}\n${list}`;
    // The commands of the steps, in the order the steps name them.
    const commands = [...block.matchAll(/`((?:yarn|node|sdlc) [^`]+)`/gu)].map((match) => match[1]!);
    expect(steps.length).toBeGreaterThanOrEqual(3);
    expect(commands).toEqual(['yarn build', 'node scripts/install.mjs', 'sdlc bind --checkout']);
    expect(joined(block)).toMatch(/an older installed shim refuses the new form of the binding/u);
  });
});
