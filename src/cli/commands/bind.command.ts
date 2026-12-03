import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../command-types.js';
import { registerDocumentedOptions, renderUsage } from '../help.js';
import { DiscoveryError } from '../../core/discovery.js';
import { bindRepository } from '../../core/repository-bind.js';

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'bind',
  summary: 'Bind the repository to an installed sdlc bundle.',
  synopsis: '<id> [--allow-downgrade]',
  description: [
    'Binds the repository that holds the working directory to the installed bundle <id> (<semVer>-<hash12>) as `scripts/install.mjs --bind` does: .sdlc/binding.json is written with the sdlc fields of the bundle\'s manifest and the source of its source record <home>/sources/<id>.json, keeping the repositoryId of the binding it replaces (a new random one otherwise), and one commit on main or master adds it and removes the legacy pin .sdlc/version.json and the six .sdlc/scripts/*.mjs entry scripts where they are committed. The registry then lists the repository under the binding\'s repositoryId. <home> is $SDLC_HOME when that is set and not empty, otherwise ~/.sdlc.',
    'A repository already bound to that bundle, with no legacy path committed, gets no commit. The command refuses with one line on standard error, and changes nothing, for an id that is not a bundle id or not installed, an installed bundle without a source record, the sdlc repository itself (a repository whose committed package.json is the sdlc package and that commits schemas/), a branch other than main or master, a detached HEAD, uncommitted changes to .sdlc/binding.json or a legacy path, and a bundle of a lower version than the bound one unless --allow-downgrade is given. A commit the hooks reject leaves the repository as it was. It changes no PATH, no shim in <home>/bin and no terminal.',
  ],
  options: [
    { name: 'allow-downgrade', type: 'boolean', default: false, description: 'Bind a bundle of a lower version than the one the repository is bound to.' },
  ],
  examples: [
    'sdlc bind 0.16.0-0123456789ab',
    'sdlc bind 0.15.0-0123456789ab --allow-downgrade',
  ],
  exitStatuses: [
    { code: 0, description: 'The repository was bound (one commit) or was already bound to that bundle.' },
    { code: 1, description: 'The id is missing, malformed or not installed, a refusal listed above applies, or an option or argument is not recognized.' },
  ],
};

export default function createBindCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'bind',
    describe: HELP.summary,
    help: HELP,
    builder: (argv) => registerDocumentedOptions(argv, HELP.options).strict(false).strictOptions().parserConfiguration({ 'parse-numbers': false }),
    handler: async (argv) => {
      if (Array.isArray(argv.allowDowngrade)) throw new DiscoveryError('Duplicate --allow-downgrade option.');
      const ids = (argv._ ?? []).slice(1).map(String);
      if (ids.length !== 1 || ids[0] === '') throw new DiscoveryError(renderUsage(HELP));
      const result = await bindRepository(process.cwd(), ids[0]!, { allowDowngrade: argv.allowDowngrade === true });
      console.log(result.status === 'committed'
        ? `bound this repository to sdlc ${result.version} (bundle ${result.id}) in commit ${result.commit}`
        : `this repository is already bound to sdlc ${result.version} (bundle ${result.id}); nothing to commit`);
      return 0;
    },
  };
}
