import type { Argv, ArgumentsCamelCase } from 'yargs';

export interface SdlcCommandContext {
  readonly repositoryRoot?: string;
  readonly schemaRegistryRoot: string;
}

export type SdlcCommandArguments = Record<string, unknown>;

export interface SdlcCommandModule {
  readonly command: string;
  readonly describe: string;
  readonly builder: (argv: Argv<SdlcCommandArguments>) => Argv<SdlcCommandArguments>;
  readonly handler: SdlcCommandHandler;
  /** Exit code when argument parsing fails for this command; defaults to the runner's rule. */
  readonly parseFailureExitCode?: number;
}

export type SdlcCommandFactory = (context: SdlcCommandContext) => SdlcCommandModule;

export type SdlcCommandBuilder = (argv: Argv<SdlcCommandArguments>) => Argv<SdlcCommandArguments>;

export type SdlcCommandHandler = (
  argv: ArgumentsCamelCase<SdlcCommandArguments>,
) => Promise<void | number> | void | number;