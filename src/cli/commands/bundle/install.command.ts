import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { registerDocumentedOptions, renderUsage } from '../../help.js';
import { installArchive } from '../../../core/bundle-archive.js';
import { installBundle } from '../../../core/bundle-install.js';
import { DiscoveryError } from '../../../core/discovery.js';
import { relinkRememberedSkills } from '../../../core/skill-links.js';

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'bundle install',
  summary: 'Install a built bundle, or a bundle archive, into the sdlc home, atomically and read-only.',
  description: [
    'Installs the bundle in --bundle, a directory built by scripts/build-bundle.mjs that holds the manifest bundle.json, into <home>/<id>, where <id> is the id of its manifest (<semVer>-<hash12>) and <home> is $SDLC_HOME when that is set and not empty, otherwise ~/.sdlc. SDLC_HOME replaces ~/.sdlc for the bundle directory only; the sdlc configuration file lookup is unchanged.',
    'The source is verified first: bundle.json validates against the schema sdlc-bundle/v1, its id and hash follow from the manifest, and every listed file has the bytes of its installedSha256. The bundle is copied into a new directory under <home>/.staging with bundle.json last, verified again, made read-only, and renamed to <home>/<id> in one step, so that a crash leaves no partial directory and concurrent installs of one id converge on one directory. The root directory of the bundle is made read-only after the rename. To remove an installed bundle, make it writable first (chmod -R u+w).',
    'An id that is already installed is verified and reported as unchanged without modifying it. A source bundle or an installed directory that disagrees with its manifest is one line on stderr and exit status 1, and nothing changes. A bundle built with a final path (the --final-path of its build) keeps the paths it was built with: they are not rewritten.',
    'A bundle can be in the portable form: its bundle.json has portable set to true, as in an archive that sdlc bundle pack wrote (given with --archive, or extracted and given with --bundle). Such a bundle holds no final path: the install puts <home>/<id> into the staged copy before the rename, exactly as the build puts a final path, and writes the bundle.json that a build for that home writes, without portable. A final path with a quote, a backtick, a $, a backslash or a line break, and a portable bundle.json whose installedSha256 differs from the sha256 of a file, install nothing and create nothing in the home.',
    'With --archive the bundle comes from an archive written by sdlc bundle pack instead of a directory, and exactly one of --bundle and --archive is required. --expect-hash is then required: the sha256 of the archive file (64 lowercase hex characters, the archives[].sha256 of a binding), compared before any member is read. Every member must be a directory or a regular file with a relative name without a .. segment; an absolute, .., symbolic-link, hard-link or other special member, a wrong, malformed, repeated or missing hash, or an archive whose content does not verify against its bundle.json installs nothing, creates nothing in the home and writes nothing outside it. The members are extracted into a temporary directory outside the home that is removed afterwards. A tampered node_modules file is caught only by the archive hash, because bundle.json does not list node_modules.',
    'With --archive and --print-id the archive is checked as the install checks it (the members, the manifest and, when --expect-hash is given, the archive hash), the bundle id is printed on one line of standard output and nothing is installed or written in the home. The id is the cache key of a CI job that caches <home>/<id>.',
    'The directories remembered by `sdlc skill install` are linked again to the SKILL.md of the bundle that was installed or found installed, so the skill links follow the bundle; a deleted directory and a regular SKILL.md are left as they are and do not change the output or the exit status. See the section "Bundle install and list" of README.md.',
  ],
  options: [
    { name: 'bundle', type: 'string', placeholder: 'directory', description: 'The directory of the built bundle to install. Exactly one of --bundle and --archive is required.' },
    { name: 'archive', type: 'string', placeholder: 'file', description: 'The archive written by sdlc bundle pack to install instead of a directory.' },
    { name: 'expect-hash', type: 'string', placeholder: 'sha256', description: 'The sha256 of the archive file, 64 lowercase hex characters. Required with --archive unless --print-id is given.' },
    { name: 'print-id', type: 'boolean', default: false, description: 'With --archive, print the bundle id of the archive and install nothing.' },
    { name: 'json', type: 'boolean', default: false, description: 'Emit the cli-bundle-install/v1 JSON response.' },
  ],
  examples: [
    'sdlc bundle install --bundle ./out/bundle',
    'sdlc bundle install --bundle ./out/bundle --json',
    'sdlc bundle install --archive ./sdlc.tar.gz --expect-hash <sha256>',
    'sdlc bundle install --archive ./sdlc.tar.gz --print-id',
  ],
  exitStatuses: [
    { code: 0, description: 'The bundle was installed (created) or was already installed and verified (unchanged).' },
    { code: 1, description: 'Neither or both of --bundle and --archive are given, an option is given twice, the directory or archive does not exist, the hash is missing, malformed or wrong, an archive member is unsafe, the source bundle or the installed directory disagrees with its manifest, a portable bundle cannot be given its final path, the install failed, or an option or argument is not recognized.' },
  ],
};

export default function createBundleInstallCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'bundle install',
    describe: HELP.summary,
    help: HELP,
    builder: (argv) => registerDocumentedOptions(argv, HELP.options),
    handler: async (argv) => {
      for (const name of ['bundle', 'archive', 'expect-hash', 'print-id', 'json']) if (Array.isArray(argv[name])) throw new DiscoveryError(`Duplicate --${name} option.`);
      const hasBundle = typeof argv.bundle === 'string' && argv.bundle.length > 0;
      const hasArchive = typeof argv.archive === 'string' && argv.archive.length > 0;
      if (!hasBundle && !hasArchive) throw new DiscoveryError(renderUsage(HELP));
      if (hasBundle && hasArchive) throw new DiscoveryError('--bundle and --archive cannot be used together: give the directory of a built bundle or an archive.');
      const printId = argv.printId === true;
      if (hasBundle) {
        if (argv.expectHash !== undefined || printId) throw new DiscoveryError('--expect-hash and --print-id apply to --archive only.');
        const result = await installBundle(argv.bundle as string);
        await relinkRememberedSkills(result.id);
        if (argv.json === true) console.log(JSON.stringify(result, null, 2));
        else console.log(`${result.status} ${result.id} ${result.path}`);
        return 0;
      }
      const result = await installArchive(argv.archive as string, { printId, ...(argv.expectHash !== undefined ? { expectHash: String(argv.expectHash) } : {}) });
      if (result.printed !== true) await relinkRememberedSkills(result.id);
      if (result.printed === true) console.log(result.id);
      else if (argv.json === true) console.log(JSON.stringify(result, null, 2));
      else console.log(`${result.status} ${result.id} ${result.path}`);
      return 0;
    },
  };
}
