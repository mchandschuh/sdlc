import type { SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { DiscoveryError } from '../../../core/discovery.js';
import { resolveCommandContext } from '../../../core/operative-root.js';
import { assertWorkItemId, readWorkItemData, type DataResponse } from '../../../core/record-data.js';

const USAGE = 'Usage: sdlc work-item data --work-item <work-item> --path <json-path> [--repository-root <path>] [--json]';

/** Print the selected value as 2-space JSON, the --json response, or the findings on stderr. */
function printDataResponse(response: DataResponse, json: boolean): number {
  if (json) console.log(JSON.stringify(response, null, 2));
  else if (response.valid) console.log(JSON.stringify(response.data, null, 2));
  else for (const finding of response.findings) console.error(`Finding: ${finding}`);
  return response.valid ? 0 : 1;
}

export default function createWorkItemDataCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'work-item data',
    describe: 'Read the value at an exact JSON path of one work-item.json',
    builder: (argv) => argv
      .usage(USAGE)
      .option('work-item', { type: 'string', describe: 'Work-item ID' })
      .option('path', { type: 'string', describe: 'Absolute JSON Pointer path, for example /requirements/items' })
      .option('repository-root', { type: 'string', describe: 'Use an explicit repository root' })
      .option('json', { type: 'boolean', default: false, describe: 'Emit the sdlc-cli-data/v1 JSON response' }),
    handler: async (argv) => {
      if (Array.isArray(argv.workItem)) throw new DiscoveryError('Duplicate --work-item option.');
      if (Array.isArray(argv.path)) throw new DiscoveryError('Duplicate --path option.');
      if (Array.isArray(argv.repositoryRoot)) throw new DiscoveryError('Duplicate --repository-root option.');
      if (typeof argv.workItem !== 'string' || argv.workItem.length === 0) throw new DiscoveryError(USAGE);
      if (typeof argv.path !== 'string' || argv.path.length === 0) throw new DiscoveryError(`--path requires a non-empty JSON path. ${USAGE}`);
      assertWorkItemId(argv.workItem);
      const context = await resolveCommandContext(typeof argv.repositoryRoot === 'string' ? argv.repositoryRoot : undefined);
      const response = await readWorkItemData(context.repositoryRoot, argv.workItem, argv.path);
      return printDataResponse(response, argv.json === true);
    },
  };
}
