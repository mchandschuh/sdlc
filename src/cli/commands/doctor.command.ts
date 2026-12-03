import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../command-types.js';
import { registerDocumentedOptions } from '../help.js';
import { checkLine, runDoctor } from '../../core/doctor.js';

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'doctor',
  summary: 'Check the binding, bundle, hooks, agents, registry, PATH and node of this repository and installation.',
  description: [
    'Prints one line for each of seven checks, in this order, for the repository that holds the working directory and the user\'s installation: binding (a valid .sdlc/binding.json), bundle (installed, with the id and hash of its bundle.json equal to the binding\'s; with --verify every listed file also has the bytes of the manifest), hooks (the pre-commit, pre-push, post-merge and post-checkout blocks call the shim), agents (~/.claude/agents is not a link into an sdlc source checkout), registry (the repository\'s root is registered under its identity), PATH (the first `sdlc` on the PATH of the process is the shim <home>/bin/sdlc; otherwise the line names what was found, or that none was, and the init.mjs line that registers it in the terminal) and node (the running Node satisfies the binding\'s sdlc.node). <home> is $SDLC_HOME when that is set and not empty, otherwise ~/.sdlc.',
    'A line says `ok` with what was found, or names the problem and its fix. The command exits 0 when every check passes and 1 otherwise, and writes nothing.',
  ],
  options: [
    { name: 'verify', type: 'boolean', default: false, description: 'Also check that every file the bundle manifest lists has the bytes it states.' },
  ],
  examples: ['sdlc doctor', 'sdlc doctor --verify'],
  exitStatuses: [
    { code: 0, description: 'Every check passed.' },
    { code: 1, description: 'A check found a problem, or an option or argument is not recognized.' },
  ],
};

export default function createDoctorCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'doctor',
    describe: HELP.summary,
    help: HELP,
    builder: (argv) => registerDocumentedOptions(argv, HELP.options),
    handler: async (argv) => {
      const checks = await runDoctor({ verify: argv.verify === true });
      for (const check of checks) console.log(checkLine(check));
      return checks.every((check) => check.ok) ? 0 : 1;
    },
  };
}
