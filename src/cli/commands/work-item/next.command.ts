import type { SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { resolveCommandContext } from '../../../core/operative-root.js';
import { discoverWorkItems } from '../../../core/discovery.js';
import { evaluateWorkItemReadiness } from '../../../core/work-item-readiness.js';

export default function createWorkItemNextCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'work-item next',
    describe: 'Select the first non-complete work item',
    builder: (argv) => argv
      .usage('Usage: sdlc work-item next [--json]')
      .option('json', { type: 'boolean', default: false, describe: 'Emit JSON output' }),
    handler: async (argv) => {
      const context = await resolveCommandContext();
      const report = await discoverWorkItems(context.repositoryRoot);
      const findings: string[] = [...report.findings];
      let workItem = null;
      for (const candidate of report.items) {
        if (candidate.status === 'complete') continue;
        const readiness = await evaluateWorkItemReadiness(context.repositoryRoot, candidate.workItemId, context.schemaRegistryRoot);
        if (readiness.decision === 'ready') {
          workItem = candidate;
          break;
        }
        findings.push(...readiness.findings.map((item) => `[${item.code}] ${item.message}`));
      }
      const response = { schema: 'https://schemas.handschuh.dev/sdlc/cli-work-item-next/v1', selection: workItem ? 'selected' : 'none-ready', workItem, findings: [...new Set(findings)].sort() } as const;
      if (argv.json === true) console.log(JSON.stringify(response, null, 2));
      else if (workItem) console.log(`Next work item: ${workItem.workItemId}  ${workItem.status}  ${workItem.title}`);
      else console.log('No ready work item found.');
      return report.findings.length === 0 ? 0 : 1;
    },
  };
}