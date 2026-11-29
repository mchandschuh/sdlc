import type { SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { discoverWorkItems, WORK_ITEM_LIST_SCHEMA } from '../../../core/discovery.js';
import { resolveCommandContext } from '../../../core/operative-root.js';
import { applyWorkItemListOptions, formatWorkItemListLine, parseWorkItemListOptions, terminalWidth } from '../../../core/work-item-list-filter.js';

const USAGE = 'Usage: sdlc work-item list [--work-item <work-item>] [--status <status>]... [--priority <priority>]... [--search <text>] [--sort <asc|desc>] [--limit <number>] [--json]';

export default function createWorkItemListCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'work-item list',
    describe: 'List .docs/work-items/*',
    builder: (argv) => argv
      .usage(USAGE)
      .option('work-item', { type: 'string', describe: 'Limit output to one work-item ID' })
      .option('status', { type: 'string', describe: 'Include only items with this status (repeatable; work-item statuses or written)' })
      .option('priority', { type: 'string', describe: 'Include only items with this priority (repeatable; urgent, high, medium, low, or nit; an item that states none is medium)' })
      .option('search', { type: 'string', describe: 'Include only items whose directory content contains this literal, case-sensitive text' })
      .option('sort', { type: 'string', describe: 'Order by work-item ID: asc (default) or desc' })
      .option('limit', { type: 'string', describe: 'List at most this many items, after filtering and sorting' })
      .option('json', { type: 'boolean', default: false, describe: 'Emit JSON output' }),
    handler: async (argv) => {
      const options = parseWorkItemListOptions({
        workItem: argv.workItem,
        status: argv.status,
        priority: argv.priority,
        search: argv.search,
        sort: argv.sort,
        limit: argv.limit,
      });
      const context = await resolveCommandContext();
      const report = await applyWorkItemListOptions(context.repositoryRoot, await discoverWorkItems(context.repositoryRoot), options);
      if (argv.json === true) console.log(JSON.stringify({ schema: WORK_ITEM_LIST_SCHEMA, ...report }, null, 2));
      else {
        const width = terminalWidth(process.stdout);
        console.log('Work items:');
        for (const item of report.items) console.log(formatWorkItemListLine(item, width));
        if (report.items.length === 0) console.log('  none');
        for (const finding of report.findings) console.error(`Finding: ${finding}`);
      }
      return report.findings.length === 0 ? 0 : 1;
    },
  };
}
