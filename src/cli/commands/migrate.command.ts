import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../command-types.js';
import { registerDocumentedOptions, renderUsage } from '../help.js';
import { DiscoveryError } from '../../core/discovery.js';
import { migrate, rollback } from '../../core/legacy-migration.js';

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'migrate',
  summary: 'Remove the legacy links into an sdlc source checkout after recording them, or restore them.',
  synopsis: '[--dry-run | --rollback]',
  description: [
    'Migrates the machine from the legacy layout to the installed one. It runs only from an installed bundle, through the shim (${SDLC_HOME:-$HOME/.sdlc}/bin/sdlc migrate); the removal and --dry-run also need <home>/bin/init.mjs, which the printed eval line runs (<home> is $SDLC_HOME when that is set and not empty, otherwise ~/.sdlc). It removes ~/.claude/agents when that is a symbolic link into an sdlc source checkout, and each sdlc entry in a directory of PATH that is a symbolic link whose target resolves into an sdlc source checkout. When ~/.claude/agents is a directory, it also removes the version-suffixed agent copies that earlier launches from an installed bundle left there: the regular files named <agent><suffix>.md, where <agent> is sdlc- followed by lowercase letters and hyphens and <suffix> is -<semVer>-<12 hex> as the launch derived it from a bundle id (for example sdlc-planner-0-12-3-0123456789ab.md); a launch from a bundle loads its agents with --add-dir and writes no copy any more. A source checkout is a directory that holds .claude/scripts/sdlc-orchestrator-lib.mjs and no bundle.json.',
    'Before it removes anything it writes the record <home>/migrations/<UTC timestamp>.json (schema sdlc-migration-record/v1) with the path of each link and the text the link held and the path of each agent copy it will remove. It prints one line for each removal and the line that puts the shim on a terminal\'s PATH: eval "$(node "${SDLC_HOME:-$HOME/.sdlc}/bin/init.mjs")". It removes nothing else: never another regular file (another agent definition, a development copy whose suffix starts with -dev-, a file of another name), a directory, or a link that points elsewhere (a link into <home> included), and it changes no PATH, shell startup file, repository, Git hook or <home>/bin. The legacy repository layout (.sdlc/version.json and the six entry scripts) is migrated by scripts/install.mjs --bind or sdlc bind.',
    '--dry-run prints what would be removed and writes nothing. --rollback undoes the newest record that lists a link and is not rolled back: it recreates each recorded link with its recorded text and sets rolledBackAt in the record; it never recreates an agent copy, and passes over a record that lists only copies. A path that already is the recorded link counts as restored, so it combines in either order with scripts/install.mjs --link-source. It refuses, and changes nothing, when no record is left or a recorded path holds anything else; a directory at ~/.claude/agents must be removed first.',
  ],
  options: [
    { name: 'dry-run', type: 'boolean', default: false, description: 'Print the links that would be removed and write nothing.' },
    { name: 'rollback', type: 'boolean', default: false, description: 'Recreate the links of the newest migration record that is not rolled back.' },
  ],
  examples: [
    'sdlc migrate --dry-run',
    'sdlc migrate',
    'sdlc migrate --rollback',
  ],
  exitStatuses: [
    { code: 0, description: 'The links and agent copies were removed or listed, or the links were restored, or there was nothing to migrate.' },
    { code: 1, description: 'The command does not run from an installed bundle, <home>/bin/init.mjs is missing, there is no record to roll back or a recorded path is occupied, --dry-run and --rollback are given together, or an option or argument is not recognized.' },
  ],
};

export default function createMigrateCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'migrate',
    describe: HELP.summary,
    help: HELP,
    builder: (argv) => registerDocumentedOptions(argv, HELP.options),
    handler: async (argv) => {
      if (argv.dryRun === true && argv.rollback === true) throw new DiscoveryError(`--dry-run and --rollback cannot be combined; ${renderUsage(HELP).split('\n')[0]}`);
      const result = argv.rollback === true ? await rollback() : await migrate({ dryRun: argv.dryRun === true });
      for (const line of result.lines) console.log(line);
      return 0;
    },
  };
}
