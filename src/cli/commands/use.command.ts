import { mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../command-types.js';
import { registerDocumentedOptions, renderUsage } from '../help.js';
import { resolveBundleHome, verifyBundleDirectory } from '../../core/bundle-install.js';
import { DiscoveryError } from '../../core/discovery.js';
import { bundleDirectory, isBundleId } from '../../core/repository-binding.js';

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'use',
  summary: 'Make an installed bundle the one the shim runs when nothing else chooses one.',
  synopsis: '<id>',
  description: [
    'Writes <home>/current.json (sdlc-current/v1) naming the installed bundle <id> (<semVer>-<hash12>), which the shim runs when neither SDLC_BUNDLE nor a .sdlc/binding.json chooses a bundle. <home> is $SDLC_HOME when that is set and not empty, otherwise ~/.sdlc. An id that is not a bundle id, or not installed, is one line on standard error and exit status 1, and current.json keeps its bytes. The command writes no other file.',
  ],
  options: [],
  examples: ['sdlc use 0.16.0-0123456789ab'],
  exitStatuses: [
    { code: 0, description: 'current.json names the bundle.' },
    { code: 1, description: 'The id is missing, malformed or not installed, or an option or argument is not recognized.' },
  ],
};

export default function createUseCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'use',
    describe: HELP.summary,
    help: HELP,
    builder: (argv) => registerDocumentedOptions(argv, HELP.options).strict(false).strictOptions().parserConfiguration({ 'parse-numbers': false }),
    handler: async (argv) => {
      const ids = (argv._ ?? []).slice(1).map(String);
      if (ids.length !== 1 || ids[0] === '') throw new DiscoveryError(renderUsage(HELP));
      const id = ids[0]!;
      if (!isBundleId(id)) throw new DiscoveryError(`${JSON.stringify(id)} is not a bundle id (<semVer>-<12 lowercase hex characters>, without "/" or ".."); list the installed bundles with: sdlc bundle list`);
      const home = resolveBundleHome();
      const verification = await verifyBundleDirectory(bundleDirectory(home, id));
      if (verification.findings.length > 0 || verification.id !== id) {
        throw new DiscoveryError(`bundle ${id} is not installed in ${home} or is not intact (${verification.findings[0] ?? 'no manifest'}); install it with scripts/install.mjs, or list the installed bundles with: sdlc bundle list`);
      }
      await mkdir(home, { recursive: true });
      const path = join(home, 'current.json');
      const temporary = `${path}.${process.pid}.tmp`;
      await writeFile(temporary, `${JSON.stringify({ schema: 'https://schemas.handschuh.dev/sdlc/current/v1', id }, null, 2)}\n`, 'utf8');
      await rename(temporary, path);
      console.log(`${path} now names the bundle ${id}`);
      return 0;
    },
  };
}
