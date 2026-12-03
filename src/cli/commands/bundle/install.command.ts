import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { registerDocumentedOptions, renderUsage } from '../../help.js';
import { installBundle } from '../../../core/bundle-install.js';
import { DiscoveryError } from '../../../core/discovery.js';

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'bundle install',
  summary: 'Install a built bundle into the sdlc home, atomically and read-only.',
  description: [
    'Installs the bundle in --bundle, a directory built by scripts/build-bundle.mjs that holds the manifest bundle.json, into <home>/<id>, where <id> is the id of its manifest (<semVer>-<hash12>) and <home> is $SDLC_HOME when that is set and not empty, otherwise ~/.sdlc. SDLC_HOME replaces ~/.sdlc for the bundle directory only; the sdlc configuration file lookup is unchanged.',
    'The source is verified first: bundle.json validates against the schema sdlc-bundle/v1, its id and hash follow from the manifest, and every listed file has the bytes of its installedSha256. The bundle is copied into a new directory under <home>/.staging with bundle.json last, verified again, made read-only, and renamed to <home>/<id> in one step, so that a crash leaves no partial directory and concurrent installs of one id converge on one directory. The root directory of the bundle is made read-only after the rename. To remove an installed bundle, make it writable first (chmod -R u+w).',
    'An id that is already installed is verified and reported as unchanged without modifying it. A source bundle or an installed directory that disagrees with its manifest is one line on stderr and exit status 1, and nothing changes. The paths a bundle was built with (the --final-path of its build) are not rewritten.',
  ],
  options: [
    { name: 'bundle', type: 'string', placeholder: 'directory', description: 'The directory of the built bundle to install.', required: true },
    { name: 'json', type: 'boolean', default: false, description: 'Emit the cli-bundle-install/v1 JSON response.' },
  ],
  examples: [
    'sdlc bundle install --bundle ./out/bundle',
    'sdlc bundle install --bundle ./out/bundle --json',
  ],
  exitStatuses: [
    { code: 0, description: 'The bundle was installed (created) or was already installed and verified (unchanged).' },
    { code: 1, description: '--bundle is missing or given twice, the directory does not exist, the source bundle or the installed directory disagrees with its manifest, the install failed, or an option or argument is not recognized.' },
  ],
};

export default function createBundleInstallCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'bundle install',
    describe: HELP.summary,
    help: HELP,
    builder: (argv) => registerDocumentedOptions(argv, HELP.options),
    handler: async (argv) => {
      if (Array.isArray(argv.bundle)) throw new DiscoveryError('Duplicate --bundle option.');
      if (Array.isArray(argv.json)) throw new DiscoveryError('Duplicate --json option.');
      if (typeof argv.bundle !== 'string' || argv.bundle.length === 0) throw new DiscoveryError(renderUsage(HELP));
      const result = await installBundle(argv.bundle);
      if (argv.json === true) console.log(JSON.stringify(result, null, 2));
      else console.log(`${result.status} ${result.id} ${result.path}`);
      return 0;
    },
  };
}
