import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../command-types.js';
import { registerDocumentedOptions } from '../help.js';
import { checkEntry, checkLine, runDoctor } from '../../core/doctor.js';

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'doctor',
  summary: 'Check the binding, bundle, hooks, agents, registry, PATH, node, launch, notice and skill links of this repository and installation.',
  description: [
    'Prints one line for each of nine checks, in this order, for the repository that holds the working directory and the user\'s installation: binding (a valid .sdlc/binding.json), init (the repository tracks its init scripts scripts/init.mjs and scripts/init.sh; otherwise the line names the one that is missing and the fix, `sdlc bind <id>`), source (the binding lists an archive or a source URL; otherwise the line says that the bound bundle can be installed only from an sdlc checkout that holds the bound commit, names that commit and the fix; no network is used, so whether the remote still holds the commit is not checked; without a valid binding both lines fail and refer to the binding line), bundle (installed, with the id and hash of its bundle.json equal to the binding\'s; with --verify every listed file also has the bytes of the manifest), hooks (the pre-commit, pre-push, post-merge and post-checkout blocks call the shim), agents (the bound bundle\'s .claude/agents under <home> holds agent definitions, and the repository\'s own .claude/agents holds none whose front-matter name is the name of one of them, because Claude Code would use it in place of the bundle\'s; a link at ~/.claude/agents does not fail the check, which also says, while ~/.claude/agents holds version-suffixed agent copies of earlier launches, how many there are and that `sdlc migrate` removes them), registry (the repository\'s root is registered under its identity), PATH (the first `sdlc` on the PATH of the process is the shim <home>/bin/sdlc; otherwise the line names what was found, or that none was, and the fix: `. scripts/init.sh` in this terminal and `node scripts/init.mjs --persist --yes` for every terminal) and node (the running Node satisfies the binding\'s sdlc.node). <home> is $SDLC_HOME when that is set and not empty, otherwise ~/.sdlc.',
    'In a repository bound to a local sdlc checkout (`sdlc bind --checkout`) the binding line says that a live checkout is used and names its directory; it fails when the checkout cannot run or is not approved. No bundle is bound, so init, source and bundle are ok without one; agents and node are read from the checkout; and in the sdlc repository bound to itself the hooks check accepts its own hooks.',
    'After the nine lines come a launch line (ok when ~/.claude/agents is not a symbolic link into an sdlc source checkout, otherwise a warning that names the checkout and the fix, `sdlc migrate`), a notice line (ok when the repository root tracks SDLC-NOTICE.md with the bytes of the notice of the bound bundle or checkout, when that has no notice template, and in the sdlc repository itself; a failure when the file is not tracked, differs, or is missing or changed in the working tree, or when a Git ignore rule, the export-ignore attribute or the index flag skip-worktree or assume-unchanged hides it) and one skill:<dir> line for each directory remembered in <home>/skills.json, in the order of that file (ok when <dir>/SKILL.md links to the SKILL.md of the bundle sdlc runs, otherwise the warning and fix of `sdlc skill status`).',
    'A line is `<name>: ok (<what was found>)`, `<name>: warn: <problem>; fix: <fix>` for a problem that does not stop sdlc from working, or `<name>: <problem>; fix: <fix>` for a failure. The command exits 1 when a line is a failure and 0 otherwise, and writes nothing. With --json it prints the checks as one cli-checks/v1 document, in the order of the lines. See the section "Installation" of README.md.',
  ],
  options: [
    { name: 'verify', type: 'boolean', default: false, description: 'Also check that every file the bundle manifest lists has the bytes it states.' },
    { name: 'json', type: 'boolean', default: false, description: 'Emit the cli-checks/v1 JSON document instead of the lines.' },
  ],
  examples: ['sdlc doctor', 'sdlc doctor --verify', 'sdlc doctor --json'],
  exitStatuses: [
    { code: 0, description: 'No check failed; a warning does not change the status.' },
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
      if (argv.json === true) console.log(JSON.stringify({ checks: checks.map(checkEntry) }, null, 2));
      else for (const check of checks) console.log(checkLine(check));
      return checks.some((check) => check.status === 'fail') ? 1 : 0;
    },
  };
}
