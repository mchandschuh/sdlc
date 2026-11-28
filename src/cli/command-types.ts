import type { Argv, ArgumentsCamelCase } from 'yargs';

export interface SdlcCommandContext {
  readonly repositoryRoot?: string;
  readonly schemaRegistryRoot: string;
  /**
   * Render the help of a discovered command path or group with src/cli/help.ts. The runner provides it; it is
   * absent when a module is loaded outside the runner, for example by command discovery in a test.
   */
  readonly renderHelp?: (path: string) => string;
}

export type SdlcCommandArguments = Record<string, unknown>;

/** The value type of a documented option, matching the yargs option type it registers. */
export type HelpOptionType = 'string' | 'boolean' | 'number';

/** One documented option. Its long name, type, default, and demandOption are also its yargs registration. */
export interface HelpOption {
  /** The long option name without dashes, in kebab-case. */
  readonly name: string;
  readonly type: HelpOptionType;
  /** The value placeholder of a string or number option, without angle brackets. */
  readonly placeholder?: string;
  readonly description: string;
  /** The command cannot run without the option. */
  readonly required?: boolean;
  /** The option is required only under this condition, for example `--work-item is not given`. */
  readonly requiredWhen?: string;
  /** yargs itself rejects an invocation that omits the option (the option must also be `required`). */
  readonly demandOption?: boolean;
  readonly default?: string | number | boolean;
  /** The option may be given more than once. */
  readonly repeatable?: boolean;
}

/** One exit status a command produces. */
export interface HelpExitStatus {
  readonly code: number;
  readonly description: string;
}

/** The help of one command path. */
export interface CommandHelp {
  readonly kind: 'command';
  /** The command path, for example `task list` or `task test-case list`. */
  readonly path: string;
  /** One sentence that names what the command does. */
  readonly summary: string;
  /** Further paragraphs, shown below the summary. */
  readonly description?: readonly string[];
  /** The synopsis after `sdlc <path>`; generated from the options when absent. */
  readonly synopsis?: string;
  readonly options: readonly HelpOption[];
  /** Complete invocations, each starting with `sdlc <path>`. */
  readonly examples: readonly string[];
  readonly exitStatuses: readonly HelpExitStatus[];
}

/** The help of a facade group: a module that runs no operation and only reports usage when run bare. */
export interface GroupHelp {
  readonly kind: 'group';
  readonly path: string;
  readonly summary: string;
}

export type SdlcCommandHelp = CommandHelp | GroupHelp;

export interface SdlcCommandModule {
  readonly command: string;
  readonly describe: string;
  readonly builder: (argv: Argv<SdlcCommandArguments>) => Argv<SdlcCommandArguments>;
  readonly handler: SdlcCommandHandler;
  /** Exit code when argument parsing fails for this command; defaults to the runner's rule. */
  readonly parseFailureExitCode?: number;
  /** The help metadata of the module; for a parameterized module, the generic entry of its command string. */
  readonly help?: SdlcCommandHelp;
  /** For a parameterized module (`<group> <collection> list`): one help entry per registered collection name. */
  readonly expandedHelp?: readonly CommandHelp[];
}

export type SdlcCommandFactory = (context: SdlcCommandContext) => SdlcCommandModule;

export type SdlcCommandBuilder = (argv: Argv<SdlcCommandArguments>) => Argv<SdlcCommandArguments>;

export type SdlcCommandHandler = (
  argv: ArgumentsCamelCase<SdlcCommandArguments>,
) => Promise<void | number> | void | number;
