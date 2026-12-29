import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { registerDocumentedOptions } from '../../help.js';
import { resolveBundleHome } from '../../../core/bundle-install.js';
import { skillChecks, type SkillCheck } from '../../../core/skill-links.js';

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'skill status',
  summary: 'Show whether the remembered skill directories link to the bundle sdlc runs.',
  description: [
    'Lists the directories remembered in <home>/skills.json, one `skill:<dir>` check per directory in the order of the file, each in one of four states compared with the bundle that sdlc runs for the working directory, or for the root of the repository that a leading `sdlc --repository <name>` selects (the bundle of the nearest .sdlc/binding.json, or the one <home>/current.json names without a binding; in a repository bound to an sdlc checkout, the SKILL.md of that checkout): current (<dir>/SKILL.md links to that bundle\'s SKILL.md), stale (it links elsewhere, into another bundle or a source checkout), copy (it is a regular file) and missing (the directory or the file is absent). <home> is $SDLC_HOME when that is set and not empty, otherwise ~/.sdlc.',
    'A current directory prints `<dir>/SKILL.md is current`; the other three states print one line of the form `sdlc: <problem>; fix: <command>`. With --json the checks are printed as one cli-checks/v1 document, the same document `sdlc doctor --json` prints. The output is on standard output and the command exits 0. See the section "Skill links" of README.md.',
  ],
  options: [
    { name: 'json', type: 'boolean', default: false, description: 'Emit the cli-checks/v1 JSON document.' },
  ],
  examples: ['sdlc skill status', 'sdlc skill status --json'],
  exitStatuses: [
    { code: 0, description: 'The directories were listed, whatever their states.' },
    { code: 1, description: '<home>/skills.json is not valid, or an option or argument is not recognized.' },
  ],
};

/** The human line of a check: the message of an `ok` check, `sdlc: <message>; fix: <fix>` of a problem. */
export function skillLine(check: SkillCheck): string {
  return check.status === 'ok' ? check.message : `sdlc: ${check.message}; fix: ${check.fix}`;
}

export default function createSkillStatusCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'skill status',
    describe: HELP.summary,
    help: HELP,
    builder: (argv) => registerDocumentedOptions(argv, HELP.options),
    handler: async (argv) => {
      if (Array.isArray(argv.json)) throw new Error('sdlc: --json was given twice; fix: give it once');
      const checks = await skillChecks(resolveBundleHome());
      if (argv.json === true) {
        console.log(JSON.stringify({ checks }, null, 2));
        return 0;
      }
      if (checks.length === 0) console.log('no skill directory is remembered; remember one with: sdlc skill install --tool claude');
      for (const check of checks) console.log(skillLine(check));
      return 0;
    },
  };
}
