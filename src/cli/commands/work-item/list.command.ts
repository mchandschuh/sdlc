import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { registerDocumentedOptions } from '../../help.js';
import { discoverWorkItems, WORK_ITEM_LIST_SCHEMA } from '../../../core/discovery.js';
import { resolveCommandContext } from '../../../core/operative-root.js';
import { applyWorkItemListOptions, formatWorkItemListLine, parseWorkItemListOptions, terminalWidth, workItemPriority } from '../../../core/work-item-list-filter.js';

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'work-item list',
  summary: 'List the work items of the repository, request-only intake entries included.',
  description: [
    'Prints each work item with its ID, status, priority, and title, one line each, cut to the terminal width when the output is a terminal; a request-only entry has the status written, or withdrawn when its front matter has status: withdrawn. Filters apply before sorting, and --limit applies last.',
  ],
  options: [
    { name: 'work-item', type: 'string', placeholder: 'work-item', description: 'Limit the output to one work-item ID.' },
    { name: 'status', type: 'string', placeholder: 'status', repeatable: true, description: 'Include only items with this status: a work-item status or written.' },
    { name: 'priority', type: 'string', placeholder: 'priority', repeatable: true, description: 'Include only items with this priority: urgent, high, medium, low, or nit; an item that states none is medium.' },
    { name: 'search', type: 'string', placeholder: 'text', description: 'Include only items whose directory content contains this literal, case-sensitive text; field names (request front-matter keys, JSON property names, YAML keys) are not searched.' },
    { name: 'stale-decisions', type: 'boolean', default: false, description: 'Include only rejected requests whose guidelinesVersion is null or lower than the version of the guidelines committed on the primary branch; nothing is listed without guidelines there, and guidelines that do not validate are a finding.' },
    { name: 'sort', type: 'string', placeholder: 'asc|desc', description: 'Order by work-item ID: asc (the default order) or desc.' },
    { name: 'limit', type: 'string', placeholder: 'number', description: 'List at most this many items, after filtering and sorting.' },
    { name: 'json', type: 'boolean', default: false, description: 'Emit the sdlc-cli-work-item-list/v1 JSON response.' },
  ],
  examples: [
    'sdlc work-item list',
    'sdlc work-item list --status planned --status active --sort desc --limit 5 --json',
    'sdlc work-item list --stale-decisions',
    "sdlc work-item list --work-item WI-0001 --search 'help text'",
  ],
  exitStatuses: [
    { code: 0, description: 'The work items were listed without findings.' },
    { code: 1, description: 'A work item has findings, a work-item-request.md is not a valid request document, an option value is invalid or given twice, or an option or argument is not recognized.' },
  ],
};

export default function createWorkItemListCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'work-item list',
    describe: HELP.summary,
    help: HELP,
    builder: (argv) => registerDocumentedOptions(argv, HELP.options),
    handler: async (argv) => {
      const options = parseWorkItemListOptions({
        workItem: argv.workItem,
        status: argv.status,
        priority: argv.priority,
        search: argv.search,
        staleDecisions: argv.staleDecisions,
        sort: argv.sort,
        limit: argv.limit,
      });
      const context = await resolveCommandContext();
      const report = await applyWorkItemListOptions(context.repositoryRoot, await discoverWorkItems(context.repositoryRoot), options);
      if (argv.json === true) console.log(JSON.stringify({ schema: WORK_ITEM_LIST_SCHEMA, ...report }, null, 2));
      else {
        const width = terminalWidth(process.stdout);
        console.log('Work items:');
        for (const item of report.items) {
          console.log(formatWorkItemListLine(item, await workItemPriority(context.repositoryRoot, item), width));
        }
        if (report.items.length === 0) console.log('  none');
        for (const finding of report.findings) console.error(`Finding: ${finding}`);
      }
      return report.findings.length === 0 ? 0 : 1;
    },
  };
}
