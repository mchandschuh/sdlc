import { cpSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll } from 'vitest';

// Fixture repositories that several tests of a file start from are built once, with the Git commands that make them, and
// copied for each test: a copy takes less time than a single Git command.

const templates: string[] = [];

afterAll(() => {
  for (const directory of templates.splice(0)) rmSync(directory, { recursive: true, force: true });
});

/** Copy a directory as it is: symbolic links keep their targets, files their modification times. */
function copy(from: string, to: string): void {
  cpSync(from, to, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
}

/** A copy of a repository that names its own path (a linked worktree, a recorded state file) would point at the original. */
function requireRelocatable(root: string): void {
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    if (readFileSync(path).includes(root)) throw new Error(`the fixture repository cannot be a template: ${path} names the repository's own path`);
  }
}

/**
 * `build` as a function that runs it once per test file and gives every caller a repository of its own, a copy of what the
 * first call built. `track` registers each directory for removal. `build` takes no arguments and returns the root of a
 * repository that does not name its own path; a fixture that does throws.
 */
export function repositoryTemplate(build: () => Promise<string>, track: (directory: string) => void): () => Promise<string> {
  let template: Promise<string> | undefined;
  const make = async (): Promise<string> => {
    const built = await build();
    requireRelocatable(built);
    const directory = await mkdtemp(join(tmpdir(), 'sdlc-template-'));
    templates.push(directory);
    copy(built, directory);
    return directory;
  };
  return async () => {
    template ??= make();
    const source = await template;
    const root = await mkdtemp(join(tmpdir(), 'sdlc-fixture-'));
    track(root);
    copy(source, root);
    return root;
  };
}
