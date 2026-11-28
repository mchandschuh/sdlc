import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { registerDocumentedOptions, renderUsage } from '../../help.js';
import { DiscoveryError } from '../../../core/discovery.js';
import { resolveOperativeRoot } from '../../../core/operative-root.js';
import { migrateTaskLocalReferences, migrateTaskLocalReferencesForWorkItem } from '../../../core/task-local-migration.js';

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'ref migrate-task-local-up',
  summary: 'Migrate task-local references under one bounded repository scope.',
  description: [
    'Rewrites legacy task-local references in the files under --path, or under the directory of --work-item, and prints the migration report as JSON. Files are changed in place and nothing is committed; inspect the report and the diff before committing.',
  ],
  synopsis: '(--path <path> | --work-item <work-item-id>) [--json]',
  options: [
    { name: 'path', type: 'string', placeholder: 'path', description: 'Repository-relative path scope to migrate.', requiredWhen: '--work-item is not given' },
    { name: 'work-item', type: 'string', placeholder: 'work-item-id', description: 'Work-item ID whose directory is the scope to migrate.', requiredWhen: '--path is not given' },
    { name: 'json', type: 'boolean', default: false, description: 'Emit JSON output; the report is always JSON.' },
  ],
  examples: [
    'sdlc ref migrate-task-local-up --work-item WI-0001',
    'sdlc ref migrate-task-local-up --path .docs/work-items/WI-0001/steps --json',
  ],
  exitStatuses: [
    { code: 0, description: 'The scope was migrated without findings.' },
    {
      code: 1,
      description: 'Neither or both of --path and --work-item were given, an option was given twice, the scope does not exist, the migration reported findings, or an option or argument is not recognized.',
    },
  ],
};

export default function createMigrateTaskLocalCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'ref migrate-task-local-up',
    describe: HELP.summary,
    help: HELP,
    builder: (argv) => registerDocumentedOptions(argv, HELP.options),
    handler: async (argv) => {
      if (Array.isArray(argv.path)) throw new DiscoveryError('Duplicate --path option.');
      if (Array.isArray(argv.workItem)) throw new DiscoveryError('Duplicate --work-item option.');
      const path = typeof argv.path === 'string' ? argv.path : undefined;
      const workItem = typeof argv.workItem === 'string' ? argv.workItem : undefined;
      if (path && workItem) throw new DiscoveryError('--path and --work-item are mutually exclusive.');
      if (!path && !workItem) throw new DiscoveryError(renderUsage(HELP));
      const root = await resolveOperativeRoot();
      const report = path ? await migrateTaskLocalReferences(root, path) : await migrateTaskLocalReferencesForWorkItem(root, workItem!);
      console.log(JSON.stringify(report, null, 2));
      return report.findings.length === 0 ? 0 : 1;
    },
  };
}
