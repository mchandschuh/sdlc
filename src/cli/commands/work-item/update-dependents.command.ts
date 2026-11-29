import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { registerDocumentedOptions } from '../../help.js';
import { resolveCommandContext } from '../../../core/operative-root.js';
import { updateWorkItemDependents } from '../../../core/work-item-dependents.js';

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'work-item update-dependents',
  summary: 'Rebuild the reverse dependency map from the dependsOn of every work item.',
  description: [
    'Reads the dependsOn of every .docs/work-items/<id>/work-item.json in the checkout and writes .docs/work-item-dependents.json, which lists under each work item the work items that depend on it, in work-item ID order. A bare ID and a global reference to this repository are recorded; an entry for another repository is not. The map is rebuilt whole, so a dependency that is no longer declared disappears. The file is written only when its content changes, and nothing is committed.',
  ],
  options: [
    { name: 'repository-root', type: 'string', placeholder: 'path', description: 'Use an explicit repository root instead of the current directory.' },
  ],
  examples: [
    'sdlc work-item update-dependents',
  ],
  exitStatuses: [
    { code: 0, description: 'The map was written, or it already had the rebuilt content and was left as it was.' },
    {
      code: 1,
      description: 'A work-item.json cannot be read or is not valid JSON, and the map was left as it was; or an option or argument is not recognized.',
    },
  ],
};

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

export default function createWorkItemUpdateDependentsCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'work-item update-dependents',
    describe: HELP.summary,
    help: HELP,
    builder: (argv) => registerDocumentedOptions(argv, HELP.options),
    handler: async (argv) => {
      const context = await resolveCommandContext(optionalString(argv.repositoryRoot));
      const report = await updateWorkItemDependents(context.repositoryRoot);
      if (report.changed) console.log(`Wrote ${report.path}; its content changed.`);
      else console.log(`${report.path} already has the rebuilt content; it was not changed.`);
      return 0;
    },
  };
}
