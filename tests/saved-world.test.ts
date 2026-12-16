import { afterAll, describe, expect, it } from 'vitest';
import { chmod, lstat, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { cleanupWorlds, createConsumer, createWorld, savedWorld, snapshotRepository, snapshotTree, type World } from './support/installer.js';

// Tests of the test helper `savedWorld`: a test that changes its world must not change the world the next one starts from.

afterAll(cleanupWorlds);

describe('savedWorld', () => {
  it('builds once and puts back every file, mode, time, link and Git state at the same path', async () => {
    let builds = 0;
    const installed = savedWorld(async (): Promise<{ world: World; consumer: string; bundle: string }> => {
      builds += 1;
      const world = await createWorld();
      const consumer = await createConsumer(world, 'consumer');
      const bundle = join(world.home, '.sdlc', 'bundle');
      await mkdir(join(bundle, 'bin'), { recursive: true });
      await writeFile(join(bundle, 'bin', 'cli.js'), `// ${bundle}\n`);
      await symlink('bin/cli.js', join(bundle, 'link'));
      await chmod(join(bundle, 'bin', 'cli.js'), 0o444);
      await chmod(join(bundle, 'bin'), 0o555);
      await chmod(bundle, 0o555);
      return { world, consumer, bundle };
    });
    const state = async (): Promise<unknown> => {
      const { world, consumer, bundle } = await installed();
      const file = await lstat(join(bundle, 'bin', 'cli.js'));
      return { world, consumer, files: await snapshotTree(world.parent), repository: await snapshotRepository(world, consumer), modified: file.mtimeMs };
    };

    const first = await state();
    const { world, consumer, bundle } = await installed();
    await chmod(bundle, 0o755);
    await chmod(join(bundle, 'bin'), 0o755);
    await rm(join(bundle, 'bin', 'cli.js'));
    await rm(join(bundle, 'link'));
    await writeFile(join(consumer, 'README.md'), 'changed\n');
    await rm(join(consumer, '.git', 'HEAD'));
    await mkdir(join(world.parent, 'extra'));

    expect(await state()).toEqual(first);
    expect(existsSync(join(world.parent, 'extra'))).toBe(false);
    expect(builds).toBe(1);
  });
});
