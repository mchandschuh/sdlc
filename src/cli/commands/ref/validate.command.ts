import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { registerDocumentedOptions, renderUsage } from '../../help.js';
import { DiscoveryError } from '../../../core/discovery.js';
import { validateReference, type ReferenceValidationReport } from '../../../core/reference.js';
import { resolveCommandContext } from '../../../core/operative-root.js';
import { validateReferenceResource } from '../../../core/reference-resolution.js';

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'ref validate',
  summary: 'Validate one reference against the registered reference schemas.',
  description: [
    'Prints the validation report as JSON. Inside a repository the reference is also checked against the repository resources; outside one, only its form is checked.',
  ],
  options: [
    { name: 'ref', type: 'string', placeholder: 'reference', description: 'Reference to validate.', required: true },
    { name: 'json', type: 'boolean', default: false, description: 'Emit JSON output; the report is always JSON.' },
  ],
  examples: [
    "sdlc ref validate --ref 'WI-0001#work-item.json#requirement/WI-0001_REQ_001'",
    "sdlc ref validate --ref 'WI-0001-10000000#intent/objectives' --json",
  ],
  exitStatuses: [
    { code: 0, description: 'The reference is valid.' },
    { code: 1, description: 'The reference is invalid, --ref is missing or given twice, or an option or argument is not recognized.' },
  ],
};

export default function createReferenceValidateCommand(context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'ref validate',
    describe: HELP.summary,
    help: HELP,
    builder: (argv) => registerDocumentedOptions(argv, HELP.options),
    handler: async (argv) => {
      if (Array.isArray(argv.ref)) throw new DiscoveryError('Duplicate --ref option.');
      if (typeof argv.ref !== 'string' || argv.ref.length === 0) throw new DiscoveryError(renderUsage(HELP));
      let repositoryRoot: string | undefined;
      try {
        const repository = await resolveCommandContext();
        repositoryRoot = repository.repositoryRoot;
      } catch {
        const report = await validateReference(context.schemaRegistryRoot, argv.ref);
        console.log(JSON.stringify(report, null, 2));
        return report.valid ? 0 : 1;
      }
      const report: ReferenceValidationReport | Awaited<ReturnType<typeof validateReferenceResource>> = await validateReferenceResource(repositoryRoot, context.schemaRegistryRoot, argv.ref);
      console.log(JSON.stringify(report, null, 2));
      return report.valid ? 0 : 1;
    },
  };
}
