import { afterAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join, resolve } from 'node:path';
import { createStubClaude, trustDirectories } from '../support/launch-bundle.js';
import {
  ORIGIN_URL, bundleCliOf, cleanupWorlds, createInstallation, environment, findExecutable, installationEnvironment, packageRoot, run, sdlc, type Installation,
} from '../support/installer.js';

// Tests of WI-0331 documentation: the structure of README.md and the anchors, links and recovery messages it promises, the
// expected-output blocks and the command block of Quick start, and the invocations of README.md and SKILL.md section 7 against the
// help of the built CLI and of the init scripts. Every run uses the temporary HOME, SDLC_HOME, TMPDIR and PATH of a world; the stub
// `claude` is the only claude that starts.

const README_PATH = join(packageRoot, 'README.md');
const SKILL_PATH = join(packageRoot, 'SKILL.md');

/** The level-two headings of README.md on master before WI-0331, recorded as literals. */
const RECORDED_HEADINGS = [
  'The installed model', 'CLI plumbing', 'Installation', 'Migrating from the legacy layout', 'Recovery messages', 'Planned direction', 'Schema validation',
  'Runtime dependencies', 'Bundle build', 'Bundle install and list', 'Version-independent shim', 'Launch from an installed bundle', 'Developing sdlc itself', 'Configuration layers',
];
const ANCHORS = ['which-sdlc-not-found', 'no-binding', 'init-sh-must-be-sourced', 'skill-stale', 'skill-copy', 'skill-missing', 'unpaired-marker'];
const SEVEN_COMMANDS = ['git clone', '. scripts/init.sh', 'node scripts/init.mjs --persist --yes', 'sdlc skill install --tool claude', 'sdlc doctor', 'sdlc launch --dry-run', 'sdlc launch'];

interface Section { readonly level: number; readonly title: string; readonly start: number; readonly end: number }

/** The lines of a document with a flag for each line inside a fenced block. */
function annotate(text: string): Array<{ text: string; fenced: boolean; fence: boolean }> {
  let open: string | undefined;
  return text.split('\n').map((line) => {
    const match = /^\s*(```+|~~~+)/u.exec(line);
    if (match !== null) {
      const marker = match[1]![0]!;
      if (open === undefined) {
        open = marker;
        return { text: line, fenced: true, fence: true };
      }
      if (open === marker) {
        open = undefined;
        return { text: line, fenced: true, fence: true };
      }
    }
    return { text: line, fenced: open !== undefined, fence: false };
  });
}

function headings(text: string): Section[] {
  const lines = annotate(text);
  const found: Array<{ level: number; title: string; start: number }> = [];
  lines.forEach((line, index) => {
    const match = line.fenced ? null : /^(#{1,6})\s+(.+?)\s*$/u.exec(line.text);
    if (match !== null) found.push({ level: match[1]!.length, title: match[2]!, start: index });
  });
  return found.map((entry, index) => {
    const next = found.slice(index + 1).find((candidate) => candidate.level <= entry.level);
    return { ...entry, end: next?.start ?? lines.length };
  });
}

/** The slug GitHub gives a heading. */
function slug(title: string): string {
  return title.toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').trim().replace(/\s/gu, '-');
}

function anchorsOf(text: string): Set<string> {
  const found = new Set<string>();
  for (const heading of headings(text)) found.add(slug(heading.title));
  for (const match of text.matchAll(/<a\s+(?:id|name)="([^"]+)"/gu)) found.add(match[1]!);
  return found;
}

/** Every `[text](target)` outside a fenced block and outside an inline code span. */
function linksOf(text: string): string[] {
  const found: string[] = [];
  for (const line of annotate(text)) {
    if (line.fenced) continue;
    const plain = line.text.replace(/`[^`]*`/gu, '');
    for (const match of plain.matchAll(/\[[^\]]*\]\(([^)\s]+)\)/gu)) found.push(match[1]!);
  }
  return found;
}

/** The fenced blocks of a range of lines as `{ language, lines }`. */
function fencesOf(text: string, start: number, end: number): Array<{ language: string; lines: string[] }> {
  const all = text.split('\n');
  const found: Array<{ language: string; lines: string[] }> = [];
  let current: { language: string; lines: string[] } | undefined;
  for (let index = start; index < end; index += 1) {
    const match = /^\s*```+(.*)$/u.exec(all[index]!);
    if (match !== null) {
      if (current === undefined) current = { language: match[1]!.trim(), lines: [] };
      else {
        found.push(current);
        current = undefined;
      }
    } else if (current !== undefined) current.lines.push(all[index]!);
  }
  return found;
}

function section(text: string, title: string, level = 2): Section {
  const found = headings(text).find((heading) => heading.level === level && heading.title === title);
  if (found === undefined) throw new Error(`no level-${level} heading "${title}"`);
  return found;
}

const normalize = (text: string): string => text.replace(/\s+/gu, ' ');

describe('WI-0331 README.md structure', { timeout: 120_000 }, () => {
  // SDLC-TEST-CASE: WI-0331-10000000_TC-DOCS-README-STRUCTURE
  it('WI-0331-10000000_TC-DOCS-README-STRUCTURE README.md opens with the audience list and a Quick start of at most 40 lines, keeps its sections, and adds the index and the PATH subsection', async () => {
    const text = await readFile(README_PATH, 'utf8');
    const all = headings(text);
    const second = all.filter((heading) => heading.level === 2);
    expect(second[0]!.title).toBe('Quick start');
    expect(second.findIndex((heading) => heading.title === 'Quick start')).toBeLessThan(second.findIndex((heading) => heading.title === 'The installed model'));

    // The three-entry list stands between the title and the first level-two heading.
    const lines = text.split('\n');
    const between = lines.slice(all.find((heading) => heading.level === 1)!.start + 1, second[0]!.start);
    expect(between.filter((line) => /^[-*]\s/u.test(line))).toHaveLength(3);
    expect(between.some((line) => /Which section do I need\?/u.test(line))).toBe(true);

    const quick = section(text, 'Quick start');
    expect(quick.end - quick.start).toBeLessThanOrEqual(40);
    const body = lines.slice(quick.start, quick.end).join('\n');
    for (const check of ['node -v', 'git --version', 'claude --version']) expect(body, check).toContain(check);
    const block = fencesOf(text, quick.start, quick.end).find((fence) => fence.lines.some((line) => line.startsWith('git clone')));
    expect(block).toBeDefined();
    const commands = block!.lines.map((line) => line.trim()).filter(Boolean).filter((line) => !line.startsWith('cd '));
    expect(commands).toHaveLength(SEVEN_COMMANDS.length);
    SEVEN_COMMANDS.forEach((expected, index) => expect(commands[index]!.startsWith(expected), `${index}: ${commands[index]}`).toBe(true));
    expect(body).toContain('only in a bound repository');

    // The task index and the PATH subsection exist, and the init and bootstrap sections link to the subsection.
    const index = section(text, 'Task index');
    const indexBody = lines.slice(index.start, index.end).join('\n');
    for (const entry of ['Install', 'Bind', 'Launch', 'Migrate', 'Recovery']) expect(indexBody, entry).toContain(`- ${entry}:`);
    const why = all.find((heading) => heading.level === 3 && heading.title === 'Why init.mjs alone does not set PATH');
    expect(why).toBeDefined();
    const target = `(#${slug('Why init.mjs alone does not set PATH')})`;
    for (const title of ['The repository init script: `scripts/init.mjs`', 'Setup for a teammate: `sdlc bootstrap`']) {
      const heading = all.find((candidate) => candidate.level === 3 && candidate.title === title);
      expect(heading, title).toBeDefined();
      expect(lines.slice(heading!.start, heading!.end).join('\n'), title).toContain(target);
    }

    // No recorded level-two heading was renamed or removed, and no wrapper heading was added.
    for (const title of RECORDED_HEADINGS) expect(second.map((heading) => heading.title), title).toContain(title);
    expect(second.map((heading) => heading.title).filter((title) => /^Reference$/iu.test(title))).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0331-10000000_TC-DOCS-LINKS-AND-ANCHORS
  it('WI-0331-10000000_TC-DOCS-LINKS-AND-ANCHORS every relative link and anchor of README.md and SKILL.md resolves, and the recorded anchors exist', async () => {
    const files = new Map<string, string>([[README_PATH, await readFile(README_PATH, 'utf8')], [SKILL_PATH, await readFile(SKILL_PATH, 'utf8')]]);
    const broken: string[] = [];
    for (const [path, text] of files) {
      for (const link of linksOf(text)) {
        if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/iu.test(link)) continue;
        const [file, anchor] = link.split('#') as [string, string | undefined];
        const target = file === '' ? path : resolve(dirname(path), file);
        if (!existsSync(target)) {
          broken.push(`${path}: ${link} names no file`);
          continue;
        }
        if (anchor === undefined || anchor === '') continue;
        const targetText = files.get(target) ?? (target.endsWith('.md') ? await readFile(target, 'utf8') : undefined);
        if (targetText !== undefined && !anchorsOf(targetText).has(anchor)) broken.push(`${path}: ${link} names no heading or anchor`);
      }
    }
    expect(broken).toEqual([]);

    const readme = files.get(README_PATH)!;
    const present = anchorsOf(readme);
    for (const anchor of ANCHORS) expect(present.has(anchor), anchor).toBe(true);
    const recovery = section(readme, 'Recovery messages');
    const table = readme.split('\n').slice(recovery.start, recovery.end).filter((line) => line.startsWith('|'));
    for (const word of ['sdlc launch', 'init.sh', 'skill install']) expect(table.some((row) => row.includes(word)), word).toBe(true);
    for (const anchor of ANCHORS) expect(table.some((row) => row.includes(`(#${anchor})`)), `a table row links #${anchor}`).toBe(true);

    // A planted broken anchor and a planted missing file are found by the same check.
    const planted = linksOf('[x](#no-such-heading) and [y](./no-such-file.md)');
    expect(planted).toEqual(['#no-such-heading', './no-such-file.md']);
    expect(anchorsOf('# A\n\n## B c\n').has('no-such-heading')).toBe(false);
    expect(anchorsOf('# A\n\n## B c\n').has('b-c')).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The commands the README runs.

let inst: Installation;
let stubDirectory: string;

let preparing: Promise<void> | undefined;

/** The installation the command tests share, built by the first test that needs it (the structure tests need none). */
function ready(): Promise<void> {
  preparing ??= (async () => {
    inst = await createInstallation('1.1.0', { origin: ORIGIN_URL });
    stubDirectory = (await createStubClaude(inst.world.parent)).directory;
    await trustDirectories(inst.world.home, [inst.sdlcHome]);
  })();
  return preparing;
}

afterAll(cleanupWorlds, 120_000);

function withStub(extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return { PATH: [join(inst.sdlcHome, 'bin'), stubDirectory, inst.world.path].join(delimiter), ...extra };
}

/** The regular expression of a quoted message: every `<placeholder>` stands for any text, the rest is literal, and the whole line matches. */
function messagePattern(message: string): RegExp {
  const parts = message.split(/<[A-Za-z][^<>]*>/u).map((part) => part.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'));
  return new RegExp(`^${parts.join('.+')}$`, 'u');
}

/** The quoted message under the heading with an explicit anchor: the first fenced block after it. */
function quotedMessage(text: string, anchor: string): string {
  const lines = text.split('\n');
  const at = lines.findIndex((line) => line.includes(`<a id="${anchor}">`));
  expect(at, `anchor ${anchor}`).toBeGreaterThanOrEqual(0);
  const next = lines.findIndex((line, index) => index > at && /^<a id="/u.test(line));
  const fence = fencesOf(text, at, next < 0 ? lines.length : next)[0];
  expect(fence, `a fenced message under ${anchor}`).toBeDefined();
  return fence!.lines.join('\n');
}

describe('WI-0331 README.md against the commands', { timeout: 900_000 }, () => {
  // SDLC-TEST-CASE: WI-0331-10000000_TC-DOCS-RECOVERY-MESSAGES
  it('WI-0331-10000000_TC-DOCS-RECOVERY-MESSAGES each quoted Recovery message matches the line the code prints', async () => {
    await ready();
    const readme = await readFile(README_PATH, 'utf8');
    const lineOf = (output: string, prefix: string): string => {
      const found = output.split('\n').find((line) => line.startsWith(prefix));
      expect(found, `${prefix} in ${output}`).toBeDefined();
      return found!;
    };

    // no-binding: an unbound directory.
    const unbound = join(inst.world.parent, 'recovery-unbound');
    await mkdir(unbound, { recursive: true });
    const noBinding = await bundleCliOf(inst, ['launch'], { cwd: unbound });
    expect(noBinding.code).toBe(3);

    // init-sh-must-be-sourced: init.sh executed.
    const executed = await run(findExecutable('bash'), ['scripts/init.sh'], inst.consumer, installationEnvironment(inst, { PATH: inst.world.path }));
    expect(executed.code).toBe(1);

    // skill-stale, skill-copy, skill-missing: three directories in the three states.
    const skills = join(inst.world.parent, 'recovery-skills');
    await rm(skills, { recursive: true, force: true });
    const [stale, copy, missing] = ['stale', 'copy', 'missing'].map((name) => join(skills, name));
    for (const directory of [stale!, copy!, missing!]) {
      const installed = await sdlc(inst, ['skill', 'install', '--dir', directory]);
      expect(installed.code, installed.stderr).toBe(0);
    }
    const foreign = join(skills, 'checkout-SKILL.md');
    await writeFile(foreign, 'a skill of a source checkout\n');
    await rm(join(stale!, 'SKILL.md'));
    await symlink(foreign, join(stale!, 'SKILL.md'));
    await rm(join(copy!, 'SKILL.md'));
    await writeFile(join(copy!, 'SKILL.md'), 'a copy\n');
    await rm(missing!, { recursive: true, force: true });
    const doctor = await bundleCliOf(inst, ['doctor']);
    const status = await bundleCliOf(inst, ['skill', 'status']);
    expect(status.code, status.stderr).toBe(0);

    // unpaired-marker: a startup file with a lone marker.
    const profile = join(inst.world.home, 'recovery-profile');
    await writeFile(profile, '# >>> sdlc >>>\nexport X=1\n');
    const unpaired = await run(process.execPath, [join(inst.consumer, 'scripts', 'init.mjs'), '--persist', '--yes', '--shell', 'bash', '--profile', profile], inst.consumer, installationEnvironment(inst));
    expect(unpaired.code).not.toBe(0);

    // which-sdlc-not-found: no sdlc on PATH.
    const noPath = await run(process.execPath, [join(inst.sdlcHome, inst.id, 'bin', 'cli.js'), 'doctor'], inst.consumer, environment(inst.world, { PATH: inst.world.path }));

    const produced: Record<string, string> = {
      'which-sdlc-not-found': lineOf(noPath.stdout, 'PATH:'),
      'no-binding': noBinding.stderr.trimEnd(),
      'init-sh-must-be-sourced': executed.stderr.trimEnd(),
      'skill-stale': lineOf(doctor.stdout, `skill:${stale}`),
      'skill-copy': lineOf(doctor.stdout, `skill:${copy}`),
      'skill-missing': lineOf(doctor.stdout, `skill:${missing}`),
      'unpaired-marker': unpaired.stderr.trimEnd(),
    };
    expect(Object.keys(produced).sort()).toEqual([...ANCHORS].sort());
    for (const anchor of ANCHORS) {
      const quoted = quotedMessage(readme, anchor);
      expect(produced[anchor], anchor).toMatch(messagePattern(quoted));
    }
    // The `skill status` lines carry the same problems.
    for (const directory of [stale!, copy!, missing!]) expect(status.stdout).toContain(`${directory}`);
    // A planted wrong message does not match.
    expect(produced['no-binding']).not.toMatch(messagePattern('sdlc: there is no binding for <path>; fix: sdlc bind'));
  });

  // SDLC-TEST-CASE: WI-0331-10000000_TC-DOCS-EXPECTED-OUTPUT
  it('WI-0331-10000000_TC-DOCS-EXPECTED-OUTPUT the expected-output blocks of Quick start have the shape of the real output', async () => {
    await ready();
    const readme = await readFile(README_PATH, 'utf8');
    const quick = section(readme, 'Quick start');
    const blocks = fencesOf(readme, quick.start, quick.end).filter((fence) => fence.language === 'text');
    expect(blocks).toHaveLength(2);
    const [doctorBlock, dryRunBlock] = blocks as [typeof blocks[number], typeof blocks[number]];

    const real = await sdlc(inst, ['doctor'], { extra: withStub() });
    expect(real.code, real.stdout + real.stderr).toBe(0);
    const names = new Set(real.stdout.split('\n').filter((line) => /^[A-Za-z][\w:/.-]*: ok \(/u.test(line)).map((line) => line.slice(0, line.indexOf(':'))));
    expect(doctorBlock.lines.length).toBeGreaterThan(0);
    for (const line of doctorBlock.lines) {
      const match = /^([A-Za-z][\w-]*): ok \(/u.exec(line);
      expect(match, line).not.toBeNull();
      expect(names.has(match![1]!), `${line} names a check the real output prints as ok`).toBe(true);
    }

    const dry = await sdlc(inst, ['launch', '--dry-run'], { extra: withStub() });
    expect(dry.code, dry.stderr).toBe(0);
    const firstWords = (line: string): string => line.split(/\s+/u)[0]!;
    expect(firstWords(dryRunBlock.lines[0]!)).toBe(firstWords(dry.stdout.split('\n')[0]!));
    expect(firstWords(dryRunBlock.lines[0]!)).toBe('repository:');
  });

  // SDLC-TEST-CASE: WI-0331-10000000_TC-QUICK-START-END-TO-END
  it('WI-0331-10000000_TC-QUICK-START-END-TO-END the Quick start command block runs from a clone to sdlc launch --dry-run', async () => {
    const readme = await readFile(README_PATH, 'utf8');
    const quick = section(readme, 'Quick start');
    const block = fencesOf(readme, quick.start, quick.end).find((fence) => fence.lines.some((line) => line.startsWith('git clone')))!;
    const commands = block.lines.filter((line) => line.trim() !== '');
    expect(commands.at(-1)).toBe('sdlc launch');

    // A fresh world, a bound fixture repository, an empty sdlc home and a stub claude.
    const machine = await createInstallation('1.2.0', { origin: ORIGIN_URL });
    const claude = (await createStubClaude(machine.world.parent)).directory;
    const checkoutPath = machine.checkout.source;
    await rm(join(machine.world.home, '.sdlc'), { recursive: true, force: true }).catch(async () => {
      await run('chmod', ['-R', 'u+w', join(machine.world.home, '.sdlc')], machine.world.parent, environment(machine.world));
      await rm(join(machine.world.home, '.sdlc'), { recursive: true, force: true });
    });
    expect(existsSync(join(machine.world.home, '.sdlc'))).toBe(false);
    await trustDirectories(machine.world.home, [join(machine.world.home, '.sdlc')]);

    // Only the clone URL, `--sdlc <checkout>` and `--yes` are added; the final launch is dropped.
    const lines = commands.slice(0, -1).map((line) => {
      let edited = line.replace('<repository-url>', machine.consumer);
      if (edited.startsWith('. scripts/init.sh')) edited = `${edited} --sdlc ${checkoutPath} --yes`;
      return edited;
    });
    expect(lines.at(-1)).toBe('sdlc launch --dry-run');
    const script = ['set -e', ...lines, 'echo "last command ok"'].join('\n');
    const work = join(machine.world.parent, 'quick-start');
    await mkdir(work, { recursive: true });
    const env = environment(machine.world, { PATH: [claude, machine.world.path].join(delimiter), SHELL: '/bin/bash' });
    const ran = await run(findExecutable('bash'), ['--norc', '--noprofile', '-c', script], work, env);
    expect(ran.code, `${ran.stdout}\n${ran.stderr}`).toBe(0);
    expect(ran.stdout).toContain('last command ok');
    expect(ran.stdout.split('\n').filter((line) => /^[A-Za-z][\w:/.-]*: (?!ok \(|warn: ).*; fix: /u.test(line)), 'a doctor line that fails').toEqual([]);
    expect(ran.stdout).toContain('repository: ');
    expect(existsSync(join(machine.world.home, '.bashrc'))).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Invocations against the help.

interface Invocation { readonly file: string; readonly text: string }

/** `sdlc ...`, `node scripts/init.mjs ...` and `. scripts/init.sh ...` in the inline code spans and fenced lines of a text. */
function invocationsOf(file: string, text: string): Invocation[] {
  const found: Invocation[] = [];
  const add = (candidate: string): void => {
    const trimmed = candidate.trim();
    if (/^(?:sdlc|node scripts\/init\.mjs|\. scripts\/init\.sh)(?:\s|$)/u.test(trimmed)) found.push({ file, text: trimmed });
  };
  for (const line of annotate(text)) {
    if (line.fence) continue;
    if (line.fenced) {
      const withoutComment = line.text.replace(/\s+#\s.*$/u, '');
      const inner = /eval "\$\((node scripts\/init\.mjs[^)]*)\)"/u.exec(withoutComment);
      add(inner !== null ? inner[1]! : withoutComment.replace(/^\s*(?:\$\s+)?/u, ''));
      continue;
    }
    for (const match of line.text.matchAll(/`([^`]+)`/gu)) {
      const inner = /^eval "\$\((node scripts\/init\.mjs[^)]*)\)"$/u.exec(match[1]!);
      add(inner !== null ? inner[1]! : match[1]!);
    }
  }
  return found;
}

/** The text of a SKILL.md section: from its `## <number>.` heading to the next one. */
function skillSection(text: string, number: string): string {
  const lines = text.split('\n');
  const start = lines.findIndex((line) => line.startsWith(`## ${number}. `));
  const end = lines.findIndex((line, index) => index > start && /^## \d+\. /u.test(line));
  return lines.slice(start, end < 0 ? lines.length : end).join('\n');
}

const SHIM_COMMANDS = new Set(['version']);

describe('WI-0331 documented invocations', { timeout: 900_000 }, () => {
  // SDLC-TEST-CASE: WI-0331-10000000_TC-DOCS-INVOCATIONS
  it('WI-0331-10000000_TC-DOCS-INVOCATIONS every invocation in README.md and SKILL.md section 7 is accepted by the matching help', async () => {
    await ready();
    const helpCache = new Map<string, Promise<string | undefined>>();
    const cliHelp = (path: string): Promise<string | undefined> => {
      if (!helpCache.has(path)) {
        // The bundle's CLI, run in the fixture repository: the repository's own CLI is never started in this checkout.
        helpCache.set(path, bundleCliOf(inst, [...path.split(' ').filter(Boolean), '--help'])
          .then((result) => (result.code === 0 && result.stdout.includes(`Usage: sdlc ${path}`.trimEnd()) ? result.stdout : undefined)));
      }
      return helpCache.get(path)!;
    };
    const initHelp = (await run(process.execPath, [join(inst.consumer, 'scripts', 'init.mjs'), '--help'], inst.consumer, installationEnvironment(inst))).stdout;
    expect(initHelp).toContain('--persist');
    const initShHelp = await run(join(inst.consumer, 'scripts', 'init.sh'), ['--help'], inst.consumer, installationEnvironment(inst, { PATH: inst.world.path }));
    expect(initShHelp.code, initShHelp.stderr).toBe(0);

    async function findings(invocation: Invocation): Promise<string[]> {
      const tokens = invocation.text.replace(/\[|\]/gu, ' ').replace(/<[^<>]*>/gu, '<value>').replace(/"\$@"/gu, '').split(/\s+/u).filter(Boolean);
      const options = (list: string[]): string[] => list.filter((token) => /^--?[A-Za-z]/u.test(token)).map((token) => token.split('=')[0]!);
      const problems: string[] = [];
      if (tokens[0] === 'node' || tokens[0] === '.') {
        const help = tokens[0] === 'node' ? initHelp : `${initHelp}\n${initShHelp.stdout}`;
        for (const option of options(tokens)) if (!help.includes(option)) problems.push(`${invocation.file}: ${invocation.text}: ${option} is not in the help of the init script`);
        return problems;
      }
      let rest = tokens.slice(1);
      if (rest[0] === '--repository') rest = rest.slice(2);
      if (rest[0] === '--force-binding-override') rest = rest.slice(1);
      const words: string[] = [];
      for (const token of rest) {
        if (!/^[a-z][a-z-]*$/u.test(token)) break;
        words.push(token);
      }
      if (words.length === 1 && SHIM_COMMANDS.has(words[0]!)) return problems;
      let path: string | undefined;
      let help: string | undefined;
      for (let length = Math.min(words.length, 3); length >= 1 && help === undefined; length -= 1) {
        const candidate = words.slice(0, length).join(' ');
        help = await cliHelp(candidate);
        if (help !== undefined) path = candidate;
      }
      if (words.length === 0) {
        path = '';
        help = await bundleCliOf(inst, ['--help']).then((result) => result.stdout);
      }
      if (help === undefined) return [`${invocation.file}: ${invocation.text}: no command of the catalog is named by "${words.join(' ')}"`];
      for (const option of options(rest.slice(words.length))) {
        if (option === '--help' || option === '-h' || option === '--version' || option === '-v') continue;
        if (!help.includes(option)) problems.push(`${invocation.file}: ${invocation.text}: ${option} is not in the help of sdlc ${path}`);
      }
      return problems;
    }

    const readme = await readFile(README_PATH, 'utf8');
    const skill = skillSection(await readFile(SKILL_PATH, 'utf8'), '7');
    const invocations = [...invocationsOf('README.md', readme), ...invocationsOf('SKILL.md', skill)];
    expect(invocations.length).toBeGreaterThan(40);
    expect(invocations.some((invocation) => invocation.text.startsWith('. scripts/init.sh'))).toBe(true);
    expect(invocations.some((invocation) => invocation.text.startsWith('node scripts/init.mjs --persist'))).toBe(true);
    const unique = [...new Map(invocations.map((invocation) => [`${invocation.file}\u0000${invocation.text}`, invocation])).values()];
    const problems: string[] = [];
    for (const invocation of unique) problems.push(...await findings(invocation));
    expect(problems).toEqual([]);

    // A planted invocation with an unknown option and a planted unknown command are found.
    expect(await findings({ file: 'planted', text: 'sdlc doctor --no-such-option' })).toHaveLength(1);
    expect(await findings({ file: 'planted', text: 'sdlc no-such-command --json' })).toHaveLength(1);
    expect(await findings({ file: 'planted', text: 'node scripts/init.mjs --no-such-option' })).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The help names a README.md section.

describe('WI-0331 help and README.md sections', { timeout: 900_000 }, () => {
  // SDLC-TEST-CASE: WI-0331-10000000_TC-HELP-README-SECTIONS
  it('WI-0331-10000000_TC-HELP-README-SECTIONS the help of each added or changed command names a README.md section', async () => {
    await ready();
    const readme = await readFile(README_PATH, 'utf8');
    const titles = headings(readme).map((heading) => heading.title);
    const sectionOf = (help: string): string | undefined => {
      const flat = normalize(help);
      const match = /(?:section|sections) "([^"]+)"(?: of README\.md)?/u.exec(flat) ?? /README\.md, section "([^"]+)"/u.exec(flat);
      return match?.[1];
    };
    const commands: Array<[string, string[], string]> = [
      ['launch', ['launch', '--help'], 'launch'],
      ['skill install', ['skill', 'install', '--help'], 'skill-install'],
      ['skill status', ['skill', 'status', '--help'], 'skill-status'],
      ['doctor', ['doctor', '--help'], 'doctor'],
      ['use', ['use', '--help'], 'use'],
      ['bind', ['bind', '--help'], 'bind'],
      ['bundle install', ['bundle', 'install', '--help'], 'bundle-install'],
    ];
    for (const [name, args, golden] of commands) {
      const result = await bundleCliOf(inst, args);
      expect(result.code, `${name}: ${result.stderr}`).toBe(0);
      const named = sectionOf(result.stdout);
      expect(named, `${name} names a section`).toBeDefined();
      expect(titles, `${name}: ${named}`).toContain(named);
      const recorded = await readFile(join(packageRoot, 'tests', 'fixtures', 'cli-help', `${golden}.txt`), 'utf8');
      expect(normalize(recorded), `${name} golden help`).toContain(`"${named}"`);
    }
    const init = await run(process.execPath, [join(inst.consumer, 'scripts', 'init.mjs'), '--help'], inst.consumer, installationEnvironment(inst));
    expect(titles).toContain(sectionOf(init.stdout));
    const initSh = await run(join(inst.consumer, 'scripts', 'init.sh'), ['--help'], inst.consumer, installationEnvironment(inst, { PATH: inst.world.path }));
    expect(titles).toContain(sectionOf(initSh.stdout));
  });
});
