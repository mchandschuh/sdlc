import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { registerDocumentedOptions, renderUsage } from '../../help.js';
import { DiscoveryError } from '../../../core/discovery.js';
import { resolveCommandContext } from '../../../core/operative-root.js';
import { buildWorkItemTrace, formatWorkItemTrace } from '../../../core/work-item-trace.js';

const WORK_ITEM_ID = /^[A-Z]{1,10}-[0-9]+$/u;

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'work-item trace',
  summary: 'Trace the acceptance criteria of one work item to its test cases, implementations, markers, and executions.',
  description: [
    'Reads work-item.json and the task records of the work item and the SDLC-TEST-CASE markers in the committed tree (HEAD), and writes nothing. It prints one row per acceptance criterion and covering test case, with the testImplementations entries, markers, and recorded executions of the case, and each gap with its remediation.',
  ],
  options: [
    { name: 'work-item', type: 'string', placeholder: 'work-item', description: 'Work-item ID.', required: true },
    { name: 'repository-root', type: 'string', placeholder: 'path', description: 'Use an explicit repository root instead of the current directory.' },
    { name: 'json', type: 'boolean', default: false, description: 'Emit the sdlc-cli-work-item-trace/v2 JSON response.' },
  ],
  examples: [
    'sdlc work-item trace --work-item WI-0001',
    'sdlc work-item trace --work-item WI-0001 --repository-root /path/to/repository --json',
  ],
  exitStatuses: [
    { code: 0, description: 'Every acceptance criterion is traced, with no gap and no unresolved reference.' },
    {
      code: 1,
      description: 'A gap or an unresolved reference remains, --work-item is missing, malformed, or given twice, the work item is not found or request-only, its work-item.json or a task record cannot be read, or an option or argument is not recognized.',
    },
  ],
};

export default function createWorkItemTraceCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'work-item trace',
    describe: HELP.summary,
    help: HELP,
    builder: (argv) => registerDocumentedOptions(argv, HELP.options),
    handler: async (argv) => {
      if (Array.isArray(argv.workItem)) throw new DiscoveryError(`Duplicate --work-item option. ${renderUsage(HELP)}`);
      if (typeof argv.workItem !== 'string' || argv.workItem.length === 0) throw new DiscoveryError(renderUsage(HELP));
      if (!WORK_ITEM_ID.test(argv.workItem)) throw new DiscoveryError(`Invalid work-item ID: ${argv.workItem}`);
      const context = await resolveCommandContext(typeof argv.repositoryRoot === 'string' ? argv.repositoryRoot : undefined);
      const report = await buildWorkItemTrace(context.repositoryRoot, argv.workItem, context.schemaRegistryRoot);
      if (argv.json === true) console.log(JSON.stringify(report, null, 2));
      else for (const line of formatWorkItemTrace(report)) console.log(line);
      return report.valid ? 0 : 1;
    },
  };
}
