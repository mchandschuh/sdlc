import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { registerDocumentedOptions } from '../../help.js';
import { listBundles } from '../../../core/bundle-list.js';
import { DiscoveryError } from '../../../core/discovery.js';

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'bundle list',
  summary: 'List the installed bundles with their sizes and the registered repositories that reference them.',
  description: [
    'Lists the bundles installed in <home>, where <home> is $SDLC_HOME when that is set and not empty, otherwise ~/.sdlc: the directories named <semVer>-<hash12> that hold a bundle.json, in ascending order of id, each with its size in bytes (the sum of the sizes of the regular files below it, symbolic links not followed) and the registered repositories that reference it. .staging, plain files and other directories are ignored; an empty or absent home lists nothing.',
    'A bundle is referenced by a registered repository (an entry of repositories in the sdlc configuration) when .sdlc/version.json in the committed tree of that repository\'s primary branch has a version equal to the version of the bundle. A bundle that no registered repository references is printed as unreferenced. A repository whose path does not exist, or whose pin is absent or not valid, references nothing and does not fail the command. The command writes nothing.',
  ],
  options: [
    { name: 'json', type: 'boolean', default: false, description: 'Emit the cli-bundle-list/v1 JSON response.' },
  ],
  examples: [
    'sdlc bundle list',
    'sdlc bundle list --json',
  ],
  exitStatuses: [
    { code: 0, description: 'The installed bundles were listed, or none is installed.' },
    { code: 1, description: 'An option is given twice, the sdlc configuration cannot be read, or an option or argument is not recognized.' },
  ],
};

export default function createBundleListCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'bundle list',
    describe: HELP.summary,
    help: HELP,
    builder: (argv) => registerDocumentedOptions(argv, HELP.options),
    handler: async (argv) => {
      if (Array.isArray(argv.json)) throw new DiscoveryError('Duplicate --json option.');
      const result = await listBundles();
      if (argv.json === true) console.log(JSON.stringify(result, null, 2));
      else if (result.bundles.length === 0) console.log(`No bundles installed in ${result.home}.`);
      else for (const bundle of result.bundles) console.log(`${bundle.id} ${bundle.sizeBytes} bytes ${bundle.referencedBy.length === 0 ? 'unreferenced' : bundle.referencedBy.join(', ')}`);
      return 0;
    },
  };
}
