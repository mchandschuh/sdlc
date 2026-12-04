import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { registerDocumentedOptions, renderUsage } from '../../help.js';
import { DiscoveryError } from '../../../core/discovery.js';
import { packBundle } from '../../../core/bundle-archive.js';

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'bundle pack',
  summary: 'Write an installed bundle as an archive that bundle install --archive installs.',
  description: [
    'Verifies the installed bundle <home>/<id> against its manifest bundle.json, where <home> is $SDLC_HOME when that is set and not empty, otherwise ~/.sdlc, and writes it as a gzip-compressed tar archive of directories and regular files with names relative to the bundle root, to --out (default ./<id>.tar.gz in the working directory). Symbolic links are not archived and never followed, so a link of node_modules is missing from the installed copy; the archive keeps the final paths of the build, and the same bundle always gives the same archive.',
    'The report gives the archive path and its sha256, the value that bundle install --archive takes as --expect-hash and a binding records as archives[].sha256. An id that is not installed, or an installed bundle that fails the verification, writes no archive and exits 1.',
  ],
  options: [
    { name: 'id', type: 'string', placeholder: 'id', description: 'The id <semVer>-<hash12> of the installed bundle to pack.', required: true },
    { name: 'out', type: 'string', placeholder: 'file', description: 'The archive file to write. Defaults to ./<id>.tar.gz.' },
    { name: 'json', type: 'boolean', default: false, description: 'Emit the cli-bundle-pack/v1 JSON response.' },
  ],
  examples: [
    'sdlc bundle pack --id 0.16.0-0123456789ab',
    'sdlc bundle pack --id 0.16.0-0123456789ab --out ./sdlc.tar.gz --json',
  ],
  exitStatuses: [
    { code: 0, description: 'The archive was written.' },
    { code: 1, description: '--id is missing, the bundle is not installed or fails its manifest, the archive cannot be written, an option is given twice, or an option or argument is not recognized.' },
  ],
};

export default function createBundlePackCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'bundle pack',
    describe: HELP.summary,
    help: HELP,
    builder: (argv) => registerDocumentedOptions(argv, HELP.options).parserConfiguration({ 'parse-numbers': false }),
    handler: async (argv) => {
      for (const name of ['id', 'out', 'json']) if (Array.isArray(argv[name])) throw new DiscoveryError(`Duplicate --${name} option.`);
      if (typeof argv.id !== 'string' || argv.id.length === 0) throw new DiscoveryError(renderUsage(HELP));
      if (argv.out !== undefined && (typeof argv.out !== 'string' || argv.out.length === 0)) throw new DiscoveryError('--out needs a file name.');
      const result = await packBundle(argv.id, typeof argv.out === 'string' ? argv.out : `${argv.id}.tar.gz`);
      if (argv.json === true) console.log(JSON.stringify(result, null, 2));
      else console.log(`packed ${result.id} ${result.archive} ${result.sha256}`);
      return 0;
    },
  };
}
