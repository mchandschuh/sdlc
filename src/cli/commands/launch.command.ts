import type { CommandHelp, HelpOption, SdlcCommandContext, SdlcCommandModule } from '../command-types.js';
import { registerDocumentedOptions } from '../help.js';
import { launchArguments, planLaunch, runLauncher } from '../../core/bundle-launch.js';

/** The options of `scripts/launch.mjs --help`, in its order: `sdlc launch` passes every one of them to the launcher unchanged. */
const LAUNCHER_OPTIONS: readonly HelpOption[] = [
  { name: 'repository', type: 'string', placeholder: 'path', description: 'Repository to orchestrate; it also chooses the binding whose bundle is run. Given once. Default: the current directory.' },
  { name: 'name', type: 'string', placeholder: 'name', description: 'Session name. Default: the repository directory name.' },
  { name: 'planners', type: 'string', placeholder: 'n', description: 'Concurrent planners (integer of at least 1). Default: the configured cap.' },
  { name: 'strategy-reviewers', type: 'string', placeholder: 'n', description: 'Concurrent strategy reviewers (integer of at least 1). Default: the configured cap.' },
  { name: 'implementers', type: 'string', placeholder: 'n', description: 'Concurrent implementers (integer of at least 1). Default: the configured cap.' },
  { name: 'reviewers', type: 'string', placeholder: 'n', description: 'Concurrent reviewers (integer of at least 1). Default: the configured cap.' },
  { name: 'steward-every', type: 'string', placeholder: 'n', description: 'Completed work items between process reviews. Default: the configured value.' },
  { name: 'review-rounds', type: 'string', placeholder: 'n', description: 'Review rounds before the user is asked. Default: the configured value.' },
  { name: 'strategy-rounds', type: 'string', placeholder: 'n', description: 'Strategy-review rounds before the user is asked. Default: the configured value.' },
  { name: 'planner-model', type: 'string', placeholder: 'alias', description: 'Planner model (sonnet, opus, haiku, fable). Default: the configured model.' },
  { name: 'planner-upgrade-model', type: 'string', placeholder: 'alias', description: 'Model for a planner whose scope analysis asks for an upgrade. Default: the configured model.' },
  { name: 'advisor', type: 'string', placeholder: 'model|off', description: 'Advisor model for the session and its agents, or off. Default: the configured value.' },
  { name: 'gate', type: 'string', placeholder: 'command', description: 'Gate command to run before a merge; repeat for several. Replaces the configured list.' },
  { name: 'permission-mode', type: 'string', placeholder: 'mode', description: 'Claude Code permission mode. Default: acceptEdits.' },
  { name: 'take-over', type: 'boolean', description: 'Replace an entry lock whose process is no longer running. Default: off.' },
  { name: 'trust', type: 'boolean', description: 'Launch from an installed bundle only: write the trust of the bundle directory into ~/.claude.json when Claude Code does not trust it yet, and continue. Default: off.' },
  { name: 'print-config', type: 'boolean', description: 'Print the effective configuration as one JSON document (schema cli-config-show/v1) and exit.' },
  { name: 'dry-run', type: 'boolean', description: 'Run every check, print the command, and exit without launching or writing anything.' },
];

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'launch',
  summary: 'Start the agent orchestrator with the launcher of the bundle or checkout this repository is bound to.',
  synopsis: '[--repository <path>] [--name <name>] [--planners <n>] [--strategy-reviewers <n>] [--implementers <n>] [--reviewers <n>] [--steward-every <n>] [--review-rounds <n>] [--strategy-rounds <n>] [--planner-model <alias>] [--planner-upgrade-model <alias>] [--advisor <model|off>] [--gate <command>] [--permission-mode <mode>] [--take-over] [--trust] [--print-config] [--dry-run] [-- <extra claude arguments>]',
  description: [
    'Runs <home>/<id>/scripts/launch.mjs, where <id> is the bundle id of the .sdlc/binding.json nearest at or above the repository directory (the working directory, the root of the repository that a leading `sdlc --repository <name>` selects, or the --repository path), so you never name a bundle id or a path. Every argument is passed to the launcher unchanged and in order, in the working directory of the call (or in the root of the repository that a leading `sdlc --repository <name>` selects); the arguments after -- reach claude. <home> is $SDLC_HOME when that is set and not empty, otherwise ~/.sdlc.',
    'The launcher starts with standard input, output and error inherited, so claude keeps the terminal. SIGINT, SIGTERM, SIGHUP and SIGQUIT are forwarded to it, and when it dies by a signal this command ends by the same signal (the shell then reports 128 plus the signal number: 130 for SIGINT, 143 for SIGTERM); otherwise it exits with the launcher\'s exit status. The output of --dry-run, --print-config and --help of the launcher is the launcher\'s own.',
    'The options listed below are those of scripts/launch.mjs; the command adds none of its own. --repository is read once, to choose the binding, and forwarded once with the same value; given twice the command exits 2 and starts nothing. Without a binding it exits 3 with the line `sdlc: no sdlc binding for <path>; fix: sdlc bind`, and a bound bundle that is not installed in <home> exits 1 with one line that names it; nothing is started in both cases. The defaults of the options come from the configuration: `sdlc config show --origin` prints it without launching.',
    'In a repository bound to a local sdlc checkout (`sdlc bind --checkout`), the command runs <checkout>/scripts/launch.mjs instead. It first checks, for the binding it reads (also with a --repository path of another repository), that the checkout exists, is an sdlc checkout, has a build and is approved for the repository at that path on this machine; otherwise it exits 1 with the one line the shim prints and starts nothing.',
    'See the section "Launch from an installed bundle" of README.md.',
  ],
  options: LAUNCHER_OPTIONS,
  examples: [
    'sdlc launch --dry-run',
    'sdlc launch --implementers 2 --trust',
    'sdlc launch --repository ~/src/app --trust',
  ],
  exitStatuses: [
    { code: 0, description: 'The launcher finished normally, or the dry run, --print-config or help finished.' },
    { code: 1, description: 'The bound bundle is not installed, the bound checkout cannot run or is not approved, or the repository directory does not exist or has a damaged binding; or the launcher refused (its own status).' },
    { code: 2, description: '--repository was given twice or without a value.' },
    { code: 3, description: 'There is no .sdlc/binding.json at or above the repository directory.' },
  ],
};

/** The arguments rebuilt from the parsed options, used only when the process arguments are not those of this command. */
function rebuild(argv: Record<string, unknown>): string[] {
  const tokens: string[] = [];
  for (const option of LAUNCHER_OPTIONS) {
    const value = argv[option.name];
    if (value === undefined) continue;
    if (option.type === 'boolean') {
      if (value === true) tokens.push(`--${option.name}`);
    } else {
      for (const entry of Array.isArray(value) ? value : [value]) tokens.push(`--${option.name}`, String(entry));
    }
  }
  const positional = Array.isArray(argv._) ? argv._.slice(1).map(String) : [];
  const extra = Array.isArray(argv['--']) ? (argv['--'] as unknown[]).map(String) : [];
  return [...tokens, ...positional, ...(extra.length > 0 ? ['--', ...extra] : [])];
}

export default function createLaunchCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'launch',
    describe: HELP.summary,
    help: HELP,
    builder: (argv) => registerDocumentedOptions(argv, HELP.options).strict(false).parserConfiguration({ 'parse-numbers': false, 'parse-positional-numbers': false, 'populate--': true }),
    handler: async (argv) => {
      const tokens = launchArguments(process.argv, () => rebuild(argv));
      const plan = await planLaunch(tokens);
      if ('line' in plan) {
        console.error(plan.line);
        return plan.code;
      }
      return runLauncher(plan.script, tokens, plan.cwd);
    },
  };
}
