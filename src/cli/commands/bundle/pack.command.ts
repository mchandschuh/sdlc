import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { registerDocumentedOptions, renderUsage } from '../../help.js';
import { DiscoveryError } from '../../../core/discovery.js';
import { packBundle } from '../../../core/bundle-archive.js';

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'bundle pack',
  summary: 'Write an installed bundle as an archive that bundle install --archive installs.',
  description: [
    'Verifies the installed bundle <home>/<id> against its manifest bundle.json, where <home> is $SDLC_HOME when that is set and not empty, otherwise ~/.sdlc, and writes it as a gzip-compressed tar archive of directories and regular files with names relative to the bundle root, to --out (default ./<id>.tar.gz in the working directory). Symbolic links are not archived and never followed, so a link of node_modules is missing from the installed copy.',
    'The archive is portable: every file that bundle.json lists is written with the bytes of its sha256 entry, as they were before the build put the final path into the file, and the archived bundle.json has portable set to true and an installedSha256 equal to the sha256 of every file. No member holds a path of this machine, and sdlc bundle install puts the final path of the installing home in place. The same bundle always gives the same archive, and builtAt of bundle.json is the committer time of the source commit, so two builds of one commit on one machine pack to the same bytes.',
    'A bundle whose listed files cannot be brought back to those bytes, such as one built for another final path than <home>/<id>, is not packed. Nor is a bundle whose node_modules holds a native file (a name ending in .node, or an ELF, Mach-O or PE binary), which would tie the archive to one platform. The line on stderr names the file.',
    'The report gives the archive path and its sha256, the value that bundle install --archive takes as --expect-hash and a binding records as archives[].sha256. An id that is not installed, or an installed bundle that fails the verification or cannot be packed, writes no archive and exits 1.',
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
    { code: 1, description: '--id is missing, the bundle is not installed, fails its manifest, cannot be made portable or holds a native file, the archive cannot be written, an option is given twice, or an option or argument is not recognized.' },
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
