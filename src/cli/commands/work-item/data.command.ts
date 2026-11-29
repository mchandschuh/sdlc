import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { registerDocumentedOptions, renderUsage } from '../../help.js';
import { DiscoveryError } from '../../../core/discovery.js';
import { resolveCommandContext } from '../../../core/operative-root.js';
import { assertWorkItemId, readWorkItemData, type DataResponse } from '../../../core/record-data.js';

/** Print the selected value as 2-space JSON, the --json response, or the findings on stderr. */
function printDataResponse(response: DataResponse, json: boolean): number {
  if (json) console.log(JSON.stringify(response, null, 2));
  else if (response.valid) console.log(JSON.stringify(response.data, null, 2));
  else for (const finding of response.findings) console.error(`Finding: ${finding}`);
  return response.valid ? 0 : 1;
}

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'work-item data',
  summary: 'Read the value at an exact JSON path of one work-item.json.',
  description: [
    'Reads only the selected work-item.json and prints the selected value as two-space JSON. The path is an absolute JSON Pointer evaluated against the document root. A path that cannot be selected or a record that cannot be read is a finding, printed on stderr without --json.',
  ],
  options: [
    { name: 'work-item', type: 'string', placeholder: 'work-item', description: 'Work-item ID.', required: true },
    { name: 'path', type: 'string', placeholder: 'json-path', description: 'Absolute JSON Pointer path, for example /requirements/items.', required: true },
    { name: 'repository-root', type: 'string', placeholder: 'path', description: 'Use an explicit repository root instead of the current directory.' },
    { name: 'json', type: 'boolean', default: false, description: 'Emit the sdlc-cli-data/v1 JSON response.' },
  ],
  examples: [
    'sdlc work-item data --work-item WI-0001 --path /title',
    'sdlc work-item data --work-item WI-0001 --path /requirements/items --repository-root /path/to/repository --json',
  ],
  exitStatuses: [
    { code: 0, description: 'The value was selected and printed.' },
    {
      code: 1,
      description: 'The path cannot be selected or the record cannot be read, --work-item or --path is missing, malformed, or given twice, or an option or argument is not recognized.',
    },
  ],
};

export default function createWorkItemDataCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'work-item data',
    describe: HELP.summary,
    help: HELP,
    builder: (argv) => registerDocumentedOptions(argv, HELP.options),
    handler: async (argv) => {
      if (Array.isArray(argv.workItem)) throw new DiscoveryError('Duplicate --work-item option.');
      if (Array.isArray(argv.path)) throw new DiscoveryError('Duplicate --path option.');
      if (Array.isArray(argv.repositoryRoot)) throw new DiscoveryError('Duplicate --repository-root option.');
      if (typeof argv.workItem !== 'string' || argv.workItem.length === 0) throw new DiscoveryError(renderUsage(HELP));
      if (typeof argv.path !== 'string' || argv.path.length === 0) throw new DiscoveryError(`--path requires a non-empty JSON path. ${renderUsage(HELP)}`);
      assertWorkItemId(argv.workItem);
      const context = await resolveCommandContext(typeof argv.repositoryRoot === 'string' ? argv.repositoryRoot : undefined);
      const response = await readWorkItemData(context.repositoryRoot, argv.workItem, argv.path);
      return printDataResponse(response, argv.json === true);
    },
  };
}
