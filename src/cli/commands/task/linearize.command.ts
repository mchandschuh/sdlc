import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { registerDocumentedOptions, renderUsage } from '../../help.js';
import { DiscoveryError } from '../../../core/discovery.js';
import { buildDependencyGraph } from '../../../core/dependency-graph.js';
import { resolveOperativeRoot } from '../../../core/operative-root.js';

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'task linearize',
  summary: 'Order the tasks of a work item by their explicit dependencies.',
  description: ['Validates the dependsOn graph of the task records and prints a deterministic topological order; a cycle, a missing dependency, or an unreadable record is a finding.'],
  options: [
    { name: 'work-item', type: 'string', placeholder: 'work-item', description: 'Work-item ID.', required: true },
    { name: 'json', type: 'boolean', default: false, description: 'Emit the sdlc-cli-dependency-linearization/v1 JSON report.' },
  ],
  examples: [
    'sdlc task linearize --work-item WI-0001',
    'sdlc task linearize --work-item WI-0001 --json',
  ],
  exitStatuses: [
    { code: 0, description: 'The dependency graph is valid and its order was printed.' },
    { code: 1, description: 'The graph has findings, --work-item is missing, given twice, or not found, or an option or argument is not recognized.' },
  ],
};

export default function createTaskLinearizeCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'task linearize',
    describe: HELP.summary,
    help: HELP,
    builder: (argv) => registerDocumentedOptions(argv, HELP.options),
    handler: async (argv) => {
      if (Array.isArray(argv.workItem)) throw new DiscoveryError('Duplicate --work-item option.');
      if (typeof argv.workItem !== 'string' || argv.workItem.length === 0) throw new DiscoveryError(renderUsage(HELP));
      const report = await buildDependencyGraph(await resolveOperativeRoot(), argv.workItem);
      if (argv.json === true) console.log(JSON.stringify(report, null, 2));
      else {
        console.log(`Task linearization for ${argv.workItem}:`);
        if (report.valid) for (const item of report.linearization) console.log(`  ${item.rank}. ${item.taskUid}${item.dependencies.length ? ` depends-on ${item.dependencies.join(', ')}` : ''}`);
        else for (const item of report.findings) console.error(`Finding [${item.code}]: ${item.message}`);
      }
      return report.valid ? 0 : 1;
    },
  };
}