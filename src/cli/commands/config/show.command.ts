import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { registerDocumentedOptions } from '../../help.js';
import { resolveRepositoryConfiguration, type ConfigLayer, type ConfigLayerName } from '../../../core/configuration.js';
import { repositoryStartingDirectory } from '../../../core/repository-selection.js';
import { resolveRepositoryRoot } from '../../../core/repository-root.js';

export const CONFIG_SHOW_SCHEMA = 'https://schemas.handschuh.dev/sdlc/cli-config-show/v1';

/** The response of `config show --json` (schema cli-config-show/v1); `origins` only with `--origin`. */
export interface ConfigShowResponse {
  readonly schema: typeof CONFIG_SHOW_SCHEMA;
  readonly repository: string | null;
  readonly layers: readonly ConfigLayer[];
  readonly config: Readonly<Record<string, unknown>>;
  readonly origins?: Readonly<Record<string, ConfigLayerName>>;
}

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'config show',
  summary: 'Show the effective sdlc configuration and which layer supplied each value.',
  description: [
    'Resolves the configuration of the repository the command runs in from its layers, lowest first: the shipped config/defaults.json of the sdlc root (defaults); <sdlc home>/config.json (user); <sdlc home>/repositories/<slug>-<id8>/config.json (user-repository); .sdlc/config.json as committed on the primary branch (repository); and the config.json of the directory SDLC_CONFIG names (environment). <sdlc home> is $SDLC_HOME when that is set and not empty, otherwise ~/.sdlc. Objects merge member by member; arrays and other values replace the value of the layers below. The command writes nothing.',
    'Without an option it prints one line per value, its JSON Pointer and its JSON value. --origin adds the layer that supplied the value. --json prints the cli-config-show/v1 response with the layers (each with its location and whether it is present), the configuration and, with --origin, the layer of each value by JSON Pointer.',
    'A layer that cannot be read, or a committed .sdlc/config.json that sets a machine-scope key (only the team policy keys gates, reviewRounds, strategyRounds, stewardEvery, stabilityImproverEvery, staleLock, acceptance, scoring and modelPolicy are accepted there), is a problem: each is one line on stderr naming the file and the key, nothing is printed on stdout, and the exit status is 1.',
  ],
  options: [
    { name: 'origin', type: 'boolean', default: false, description: 'Print the layer that supplied each value.' },
    { name: 'json', type: 'boolean', default: false, description: 'Emit the cli-config-show/v1 JSON response.' },
  ],
  examples: [
    'sdlc config show',
    'sdlc config show --origin',
    'sdlc config show --origin --json',
  ],
  exitStatuses: [
    { code: 0, description: 'The configuration was printed.' },
    { code: 1, description: 'A layer cannot be resolved (a file that is not valid, a rejected value, a machine-scope key in the committed .sdlc/config.json), or an option or argument is not recognized.' },
  ],
};

/** The value of `config` at a JSON Pointer of `origins`. */
function valueAt(config: Readonly<Record<string, unknown>>, pointer: string): unknown {
  let current: unknown = config;
  for (const segment of pointer.split('/').slice(1).map((part) => part.replaceAll('~1', '/').replaceAll('~0', '~'))) {
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

/** One line per value: `<pointer> = <JSON value>`, and `  (<layer>)` with origins. */
export function formatValues(config: Readonly<Record<string, unknown>>, origins: Readonly<Record<string, ConfigLayerName>>, withOrigin: boolean): string[] {
  return Object.entries(origins).map(([pointer, layer]) => `${pointer} = ${JSON.stringify(valueAt(config, pointer))}${withOrigin ? `  (${layer})` : ''}`);
}

export default function createConfigShowCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'config show',
    describe: HELP.summary,
    help: HELP,
    builder: (argv) => registerDocumentedOptions(argv, HELP.options),
    handler: async (argv) => {
      const repository = await resolveRepositoryRoot({ startingPath: repositoryStartingDirectory() }).then((found) => found.repositoryRoot, () => undefined);
      const report = await resolveRepositoryConfiguration(repository);
      if (!report.config || !report.origins) {
        for (const problem of report.problems) console.error(problem);
        return 1;
      }
      const withOrigin = argv.origin === true;
      if (argv.json === true) {
        const response: ConfigShowResponse = {
          schema: CONFIG_SHOW_SCHEMA,
          repository: repository ?? null,
          layers: report.layers,
          config: report.config,
          ...(withOrigin ? { origins: report.origins } : {}),
        };
        console.log(JSON.stringify(response, null, 2));
      } else {
        console.log(formatValues(report.config, report.origins, withOrigin).join('\n'));
      }
      return 0;
    },
  };
}
