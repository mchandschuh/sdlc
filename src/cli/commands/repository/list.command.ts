import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { registerDocumentedOptions } from '../../help.js';
import { listRepositories } from '../../../core/repository-registry.js';

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'repository list',
  summary: 'List the repositories registered with sdlc.',
  description: [
    'Reads, and never writes, the registry ~/.sdlc/registry.json and prints one line for every registered root: its directory name, its repository id, and the root, separated by two spaces and ordered by directory name, then id, then the registry order of the roots. Two clones with one directory name are two lines. While the registry file does not exist, the repositories map of the sdlc configuration is listed instead, each mapped path with its identity, and the --json response says legacy: true. Without either it prints "No repositories registered.". With --json it prints the sdlc-cli-repository-list/v1 response: schema, path (the registry file), legacy, and repositories (id, slug, root for every root).',
  ],
  options: [
    { name: 'json', type: 'boolean', default: false, description: 'Emit the sdlc-cli-repository-list/v1 JSON response.' },
  ],
  examples: [
    'sdlc repository list',
    'sdlc repository list --json',
  ],
  exitStatuses: [
    { code: 0, description: 'The registered repositories were listed, or none is registered.' },
    { code: 1, description: 'The registry file or the sdlc configuration is not valid, or an option or argument is not recognized.' },
  ],
};

export const REPOSITORY_LIST_SCHEMA = 'https://schemas.handschuh.dev/sdlc/cli-repository-list/v1';

export default function createRepositoryListCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'repository list',
    describe: HELP.summary,
    help: HELP,
    builder: (argv) => registerDocumentedOptions(argv, HELP.options),
    handler: async (argv) => {
      const listing = await listRepositories();
      if (argv.json === true) {
        console.log(JSON.stringify({ schema: REPOSITORY_LIST_SCHEMA, path: listing.path, legacy: listing.legacy, repositories: listing.repositories }, null, 2));
      } else if (listing.repositories.length === 0) {
        console.log('No repositories registered.');
      } else {
        for (const repository of listing.repositories) console.log(`${repository.slug}  ${repository.id}  ${repository.root}`);
      }
      return 0;
    },
  };
}
