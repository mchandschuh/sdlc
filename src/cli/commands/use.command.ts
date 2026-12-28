import { mkdir, rename, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../command-types.js';
import { registerDocumentedOptions, renderUsage } from '../help.js';
import { resolveBundleHome, verifyBundleDirectory } from '../../core/bundle-install.js';
import { DiscoveryError } from '../../core/discovery.js';
import { BINDING_PATH, bundleDirectory, isBundleId, isCheckoutSdlc, readBinding } from '../../core/repository-binding.js';
import { relinkRememberedSkills } from '../../core/skill-links.js';

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'use',
  summary: 'Make an installed bundle the one the shim runs when nothing else chooses one.',
  synopsis: '<id|path>',
  description: [
    'Writes <home>/current.json (sdlc-current/v1) naming an installed bundle, which the shim runs when neither SDLC_BUNDLE nor a .sdlc/binding.json chooses a bundle. <home> is $SDLC_HOME when that is set and not empty, otherwise ~/.sdlc. `sdlc use` does not affect bound repositories: a repository with a .sdlc/binding.json runs what its binding names, a bundle or a checkout.',
    'The one target is a bundle id (<semVer>-<hash12>) or the path of a directory. A directory names the bundle id that the nearest .sdlc/binding.json at or above it pins; . is the working directory. A binding that names a checkout names no bundle id and is refused. A target that is a valid bundle id is an id even when a directory has that name.',
    'The command prints one line that names the bundle id and its version and, for a directory, the repository root and the binding file it read. A target that is neither a bundle id nor an existing directory, a directory at or below no binding, a malformed binding, a bundle that is not installed or not intact, and a missing or repeated target are one line on standard error and exit status 1, and current.json keeps its bytes. The command writes no other file.',
    'It also links every directory remembered by `sdlc skill install` again to the SKILL.md of the bundle it writes into current.json, so the skill links follow the bundle; a deleted directory and a regular SKILL.md are left as they are. See the section "Skill links" of README.md.',
  ],
  options: [],
  examples: ['sdlc use 0.16.0-0123456789ab', 'sdlc use .', 'sdlc use ../other-repository'],
  exitStatuses: [
    { code: 0, description: 'current.json names the bundle.' },
    { code: 1, description: 'The target is missing, repeated, neither a bundle id nor an existing directory, in no binding, or names a bundle that is not installed or not intact, or an option or argument is not recognized.' },
  ],
};

interface ResolvedTarget {
  readonly id: string;
  /** The root of the repository and the binding file read, for a directory target. */
  readonly binding?: { readonly root: string; readonly path: string };
}

/** The bundle id the nearest `.sdlc/binding.json` at or above `directory` pins. A malformed nearest binding is an error, never skipped. */
async function bindingAtOrAbove(directory: string): Promise<{ readonly id: string; readonly root: string; readonly path: string }> {
  for (let current = directory; ; current = dirname(current)) {
    const reading = await readBinding(current);
    // Only `.sdlc/binding.json` binds; the legacy pin does not, as for the shim.
    if (reading.status === 'bound') {
      const path = join(current, BINDING_PATH);
      // WI-0367: a checkout binding names no bundle.
      if (isCheckoutSdlc(reading.binding.sdlc)) throw new DiscoveryError(`${path} names a checkout, not a bundle, so there is no bundle id to use; name a bundle id (sdlc bundle list).`);
      return { id: reading.binding.sdlc.id, root: current, path };
    }
    if (dirname(current) === current) throw new DiscoveryError(`${directory} is not at or below a ${BINDING_PATH}; name a bundle id, or a directory of a bound repository.`);
  }
}

async function resolveTarget(target: string): Promise<ResolvedTarget> {
  if (isBundleId(target)) return { id: target };
  const directory = resolve(target);
  let isDirectory = false;
  try {
    isDirectory = (await stat(directory)).isDirectory();
  } catch {
    // A path that cannot be examined is not an existing directory.
  }
  if (!isDirectory) throw new DiscoveryError(`${JSON.stringify(target)} is neither a bundle id (<semVer>-<12 lowercase hex characters>, without "/" or "..") nor an existing directory; list the installed bundles with: sdlc bundle list`);
  const binding = await bindingAtOrAbove(directory);
  return { id: binding.id, binding: { root: binding.root, path: binding.path } };
}

export default function createUseCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'use',
    describe: HELP.summary,
    help: HELP,
    builder: (argv) => registerDocumentedOptions(argv, HELP.options).strict(false).strictOptions().parserConfiguration({ 'parse-numbers': false }),
    handler: async (argv) => {
      const targets = (argv._ ?? []).slice(1).map(String);
      if (targets.length !== 1 || targets[0] === '') throw new DiscoveryError(renderUsage(HELP));
      const { id, binding } = await resolveTarget(targets[0]!);
      const home = resolveBundleHome();
      const verification = await verifyBundleDirectory(bundleDirectory(home, id));
      if (verification.findings.length > 0 || verification.id !== id || verification.version === undefined) {
        throw new DiscoveryError(`bundle ${id}${binding === undefined ? '' : ` (pinned by ${binding.path})`} is not installed in ${home} or is not intact (${verification.findings[0] ?? 'no manifest'}); install it with scripts/install.mjs, or list the installed bundles with: sdlc bundle list`);
      }
      await mkdir(home, { recursive: true });
      const path = join(home, 'current.json');
      const temporary = `${path}.${process.pid}.tmp`;
      await writeFile(temporary, `${JSON.stringify({ schema: 'https://schemas.handschuh.dev/sdlc/current/v1', id }, null, 2)}\n`, 'utf8');
      await rename(temporary, path);
      await relinkRememberedSkills(id, home);
      const named = `${path} now names the bundle ${id} (version ${verification.version})`;
      console.log(binding === undefined ? named : `${named}, the bundle that ${binding.path} pins for the repository ${binding.root}`);
      return 0;
    },
  };
}
