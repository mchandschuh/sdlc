import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { registerDocumentedOptions, renderUsage } from '../../help.js';
import { DiscoveryError } from '../../../core/discovery.js';
import { resolveOperativeRoot } from '../../../core/operative-root.js';
import { migrateWorkItemReferences } from '../../../core/task-local-migration.js';

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'ref migrate-work-item-up',
  summary: 'Migrate the references of one complete work-item directory.',
  description: [
    'Rewrites legacy references in every file of .docs/work-items/<work-item-id>/ and prints the migration report as JSON. Files are changed in place and nothing is committed; inspect the report and the diff before committing.',
  ],
  options: [
    { name: 'work-item', type: 'string', placeholder: 'work-item-id', description: 'Work-item ID whose directory is migrated.', required: true },
    { name: 'json', type: 'boolean', default: false, description: 'Emit JSON output; the report is always JSON.' },
  ],
  examples: [
    'sdlc ref migrate-work-item-up --work-item WI-0001',
    'sdlc ref migrate-work-item-up --work-item WI-0001 --json',
  ],
  exitStatuses: [
    { code: 0, description: 'The work item was migrated without findings.' },
    {
      code: 1,
      description: '--work-item is missing or given twice, the work-item directory does not exist, the migration reported findings, or an option or argument is not recognized.',
    },
  ],
};

export default function createMigrateWorkItemCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'ref migrate-work-item-up',
    describe: HELP.summary,
    help: HELP,
    builder: (argv) => registerDocumentedOptions(argv, HELP.options),
    handler: async (argv) => {
      if (Array.isArray(argv.workItem)) throw new DiscoveryError('Duplicate --work-item option.');
      if (typeof argv.workItem !== 'string' || argv.workItem.length === 0) throw new DiscoveryError(renderUsage(HELP));
      const report = await migrateWorkItemReferences(await resolveOperativeRoot(), argv.workItem);
      console.log(JSON.stringify(report, null, 2));
      return report.findings.length === 0 ? 0 : 1;
    },
  };
}
