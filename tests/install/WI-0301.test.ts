import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { main } from '../../src/cli/main.js';
import { validateAgainstSchema } from '../../src/core/work-item-validation.js';
import {
  CURRENT_SCHEMA_PATH,
  bindDirectory,
  currentDocument,
  exists,
  installBundle,
  removeTemporaryDirectories,
  snapshot,
  temporaryDirectory,
  writeBindingFile,
  writeCurrent,
  type FixtureBundle,
} from '../support/sdlc-shim.js';

// Tests of WI-0301: `sdlc use` takes a bundle id or a directory path. Every case runs the command in this process with a
// temporary HOME and SDLC_HOME, a chosen working directory and hand-written fixture bundles (tests/support/sdlc-shim.ts,
// which the real bundle verification accepts); the real ~/.sdlc and ~/.claude, the network and the repository's own
// .docs data are never touched.

vi.setConfig({ testTimeout: 60000 });

afterEach(removeTemporaryDirectories);

interface World {
  readonly root: string;
  /** SDLC_HOME. */
  readonly home: string;
  /** The temporary HOME. */
  readonly userHome: string;
  /** The parent of the repositories and the default working directory. */
  readonly repos: string;
}

async function world(): Promise<World> {
  const root = await temporaryDirectory('sdlc-use-');
  const home = join(root, 'home');
  const userHome = join(root, 'user');
  const repos = join(root, 'repos');
  await Promise.all([home, userHome, repos].map((directory) => mkdir(directory, { recursive: true })));
  return { root, home, userHome, repos };
}

/** A directory below `parent`, bound to `bundle` when one is given. */
async function repository(parent: string, name: string, bundle?: FixtureBundle): Promise<string> {
  const directory = join(parent, name);
  await mkdir(directory, { recursive: true });
  if (bundle !== undefined) await bindDirectory(directory, bundle);
  return directory;
}

interface UseRun {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Run `sdlc use <args>` in this process with the working directory `cwd`, the temporary HOME and SDLC_HOME, and capture the console. */
async function runUse(box: World, args: readonly string[], cwd: string): Promise<UseRun> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const names = ['HOME', 'SDLC_HOME', 'SDLC_CONFIG', 'SDLC_BUNDLE', 'XDG_CONFIG_HOME'];
  const saved = new Map(names.map((name) => [name, process.env[name]] as const));
  const originalLog = console.log;
  const originalError = console.error;
  const originalCwd = process.cwd();
  try {
    process.env.HOME = box.userHome;
    process.env.SDLC_HOME = box.home;
    process.env.XDG_CONFIG_HOME = join(box.userHome, '.config');
    delete process.env.SDLC_CONFIG;
    delete process.env.SDLC_BUNDLE;
    process.chdir(cwd);
    console.log = (...values: unknown[]) => {
      stdout.push(values.map(String).join(' '));
    };
    console.error = (...values: unknown[]) => {
      stderr.push(values.map(String).join(' '));
    };
    const code = await main(['use', ...args]);
    return { code, stdout: stdout.join('\n'), stderr: stderr.join('\n') };
  } finally {
    console.log = originalLog;
    console.error = originalError;
    process.chdir(originalCwd);
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

function lineCount(text: string): number {
  return text.split('\n').filter((line) => line !== '').length;
}

async function currentId(box: World): Promise<string> {
  return (JSON.parse(await readFile(join(box.home, 'current.json'), 'utf8')) as { id: string }).id;
}

describe('WI-0301 sdlc use with a directory path', () => {
  // SDLC-TEST-CASE: WI-0301-10000000_TC-USE-PATH
  it('WI-0301-10000000_TC-USE-PATH sdlc use with a path takes the bundle id of the nearest binding at or above the directory', async () => {
    const box = await world();
    const [B, P] = await Promise.all([installBundle(box.home, { variant: 'b' }), installBundle(box.home, { variant: 'p' })]);
    const r = await repository(box.repos, 'r', B);
    const inner = await repository(r, 'inner', P);
    const plain = await repository(r, 'plain');
    const deep = await repository(plain, join('deeper', 'still'));
    const s = await repository(box.repos, 's', P);

    const runs: [string, string, string, FixtureBundle][] = [
      ['.', r, 'the working directory itself', B],
      [s, r, 'another repository', P],
      [plain, s, 'a subdirectory without a binding, from another repository', B],
      [inner, r, 'a subdirectory with a binding of its own, which is nearer than the outer one', P],
      [deep, s, 'a directory two levels below the binding', B],
    ];
    for (const [target, cwd, description, expected] of runs) {
      const result = await runUse(box, [target], cwd);
      expect(result.code, `${description}: ${result.stderr}`).toBe(0);
      expect(await currentId(box), description).toBe(expected.id);
    }
  });

  // SDLC-TEST-CASE: WI-0301-10000000_TC-USE-ID-WINS
  it('WI-0301-10000000_TC-USE-ID-WINS a valid bundle id is an id even when a directory has that name', async () => {
    const box = await world();
    const [B, P] = await Promise.all([installBundle(box.home, { variant: 'b' }), installBundle(box.home, { variant: 'p' })]);
    // The directory is named like the id of P and holds a binding that names B.
    await repository(box.repos, P.id, B);
    const result = await runUse(box, [P.id], box.repos);
    expect(result.code, result.stderr).toBe(0);
    expect(await currentId(box)).toBe(P.id);
  });

  // SDLC-TEST-CASE: WI-0301-10000000_TC-USE-OUTPUT
  it('WI-0301-10000000_TC-USE-OUTPUT a successful use prints one line naming the bundle and writes only current.json', async () => {
    const box = await world();
    const B = await installBundle(box.home, { variant: 'b', version: '7.8.9' });
    const P = await installBundle(box.home, { variant: 'p', version: '7.8.10' });
    const r = await repository(box.repos, 'r', B);
    const bindingPath = join(r, '.sdlc', 'binding.json');
    const roots = [box.home, box.userHome, box.repos];
    const withoutCurrent = (entries: readonly string[]): string[] => entries.filter((entry) => !entry.startsWith(`${join(box.home, 'current.json')}:`));
    const current = join(box.home, 'current.json');

    const forms: [string[], FixtureBundle, boolean][] = [
      [[r], B, true],
      [[P.id], P, false],
    ];
    for (const [args, bundle, isPath] of forms) {
      const before = await snapshot(...roots);
      const result = await runUse(box, args, box.repos);
      expect(result.code, result.stderr).toBe(0);
      expect(result.stderr).toBe('');
      expect(lineCount(result.stdout)).toBe(1);
      expect(result.stdout).toContain(bundle.id);
      // The version stands apart from the id: it is still in the line when every occurrence of the id is removed.
      expect(result.stdout.replaceAll(bundle.id, '')).toContain(bundle.version);
      if (isPath) {
        expect(result.stdout).toContain(bindingPath);
        // The repository root stands apart from the path of the binding file.
        expect(result.stdout.replaceAll(bindingPath, '')).toContain(r);
      }
      const document = JSON.parse(await readFile(current, 'utf8')) as { id: string };
      expect(await validateAgainstSchema(CURRENT_SCHEMA_PATH, document)).toEqual([]);
      expect(document.id).toBe(bundle.id);
      const after = await snapshot(...roots);
      expect(withoutCurrent(after)).toEqual(withoutCurrent(before));
      expect(after.filter((entry) => entry.startsWith(`${current}:`))).toHaveLength(1);
    }
  });

  // SDLC-TEST-CASE: WI-0301-10000000_TC-USE-REFUSALS
  it('WI-0301-10000000_TC-USE-REFUSALS use refuses each failing target with one line and keeps current.json', async () => {
    const box = await world();
    const [B, C, T] = await Promise.all([installBundle(box.home, { variant: 'b' }), installBundle(box.home, { variant: 'c' }), installBundle(box.home, { variant: 't' })]);
    // A bundle that is bound but installed in another home only.
    const elsewhere = await installBundle(join(box.root, 'other-home'), { variant: 'x' });
    const file = join(box.repos, 'a-file');
    await writeFile(file, 'not a directory\n');
    const unbound = await repository(box.repos, 'unbound');
    const malformed = await repository(box.repos, 'malformed');
    await writeBindingFile(malformed, '{ this is not json\n');
    const missing = await repository(box.repos, 'missing-bundle', elsewhere);
    const tampered = await repository(box.repos, 'tampered', T);
    await writeFile(join(T.directory, 'lib', 'data.txt'), 'changed bytes\n');
    const roots = [box.home, box.userHome, box.repos];

    const targets: [string, readonly string[], string?][] = [
      ['a path that does not exist', [join(box.repos, 'nope')]],
      ['the path of a file', [file]],
      ['a directory in no binding', [unbound]],
      ['a directory whose binding is not valid JSON', [malformed]],
      ['a directory whose binding pins an id that is not installed', [missing], elsewhere.id],
      ['a directory whose binding pins a bundle with a modified file', [tampered], T.id],
      ['a string that is neither an id nor a directory', ['not-an-id']],
      ['no argument', []],
      ['two arguments', [B.id, B.id]],
    ];
    for (const start of ['named', 'absent'] as const) {
      if (start === 'named') await writeCurrent(box.home, currentDocument(C.id));
      else await rm(join(box.home, 'current.json'), { force: true });
      for (const [description, args, mention] of targets) {
        const before = await snapshot(...roots);
        const result = await runUse(box, args, box.repos);
        const label = `${start} current.json, ${description}`;
        expect(result.code, `${label}: ${result.stdout}`).toBe(1);
        expect(result.stdout, label).toBe('');
        expect(lineCount(result.stderr), `${label}: ${result.stderr}`).toBe(1);
        if (mention !== undefined) expect(result.stderr, label).toContain(mention);
        expect(await snapshot(...roots), label).toEqual(before);
      }
      if (start === 'absent') expect(await exists(join(box.home, 'current.json'))).toBe(false);
    }
  });
});
