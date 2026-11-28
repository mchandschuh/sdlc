import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { registerDocumentedOptions, renderUsage } from '../../help.js';
import { DiscoveryError } from '../../../core/discovery.js';
import { resolveCommandContext } from '../../../core/operative-root.js';
import { resolveReference } from '../../../core/reference-resolution.js';

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'ref resolve',
  summary: 'Resolve an sdlc reference to the object it points to.',
  description: [
    'Prints the resolution report as JSON: the definition of the reference and, with --depth greater than 1, the references discovered in it, each resolved once. A reference without a definition is a finding, not a near match.',
  ],
  options: [
    { name: 'ref', type: 'string', placeholder: 'reference', description: 'Reference to resolve.', required: true },
    { name: 'depth', type: 'number', placeholder: 'positive-integer', default: 1, description: 'Reference expansion depth.' },
    { name: 'json', type: 'boolean', default: false, description: 'Emit JSON output; the report is always JSON.' },
  ],
  examples: [
    "sdlc ref resolve --ref 'WI-0001#work-item.json#requirement/WI-0001_REQ_001'",
    "sdlc ref resolve --ref 'WI-0001#work-item.json#requirement/WI-0001_REQ_001' --depth 2 --json",
  ],
  exitStatuses: [
    { code: 0, description: 'The reference resolved.' },
    {
      code: 1,
      description: 'The reference did not resolve, --ref is missing or given twice, --depth is not a positive integer, the repository cannot be resolved, or an option or argument is not recognized.',
    },
  ],
};

export default function createReferenceResolveCommand(context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'ref resolve',
    describe: HELP.summary,
    help: HELP,
    builder: (argv) => registerDocumentedOptions(argv, HELP.options),
    handler: async (argv) => {
      if (Array.isArray(argv.ref)) throw new DiscoveryError('Duplicate --ref option.');
      if (typeof argv.ref !== 'string' || argv.ref.length === 0) throw new DiscoveryError(renderUsage(HELP));
      if (Array.isArray(argv.depth)) throw new DiscoveryError('Duplicate --depth option.');
      const depth = argv.depth === undefined ? 1 : Number(argv.depth);
      if (!Number.isSafeInteger(depth) || depth < 1) throw new DiscoveryError('--depth requires a positive integer.');
      const repository = await resolveCommandContext();
      const report = await resolveReference(repository.repositoryRoot, context.schemaRegistryRoot, argv.ref, depth);
      console.log(JSON.stringify(report, null, 2));
      return report.valid ? 0 : 1;
    },
  };
}
