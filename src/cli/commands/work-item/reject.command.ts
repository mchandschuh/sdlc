import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { registerDocumentedOptions, renderUsage } from '../../help.js';
import { DiscoveryError } from '../../../core/discovery.js';
import { resolveCommandContext } from '../../../core/operative-root.js';
import { recordWorkItemDecision } from '../../../core/work-item-decision.js';

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'work-item reject',
  summary: 'Record that a request is outside the guidelines, with one commit on master.',
  description: [
    'Reads the request from master only and records the `acceptance` mapping in its front matter (`decision: rejected`, `reason`, `clauses` when --clause is given, `guidelinesVersion`, `decidedBy`, `decidedAt`) with one commit on master that changes only work-item-request.md. The commit subject is `<id>: request(reject): <title>` and --reason is its body. A legacy "# Title" request is converted to front matter as `work-item withdraw` converts it.',
    '--clause names a clause of .docs/repository-guidelines.md on master (SCOPE-n, BOUND-n, CONSTRAINT-n or ROADMAP-n) and may be repeated; an unknown clause is refused. guidelinesVersion is the version of those guidelines, or null when master has no guidelines file, in which case --clause is refused. Guidelines on master that do not validate refuse the decision. --by defaults to the Git user.name of the repository; decidedAt is the time of the run.',
    'The decision recorded again with the same reason and clauses commits nothing; a different decision replaces the recorded one in one commit. The command refuses, changing nothing, a work item without a request on master, one with work-item.json there, a withdrawn request, and one whose planning branch <id>-planning exists.',
  ],
  options: [
    { name: 'work-item', type: 'string', placeholder: 'id', description: 'Work item whose request is rejected, such as WI-0001.', required: true, demandOption: true },
    { name: 'reason', type: 'string', placeholder: 'text', description: 'Why the request is outside the guidelines; it is recorded and becomes the commit body.', required: true, demandOption: true },
    { name: 'clause', type: 'string', placeholder: 'id', description: 'A clause of the guidelines on master that the decision rests on, such as SCOPE-1.', repeatable: true },
    { name: 'by', type: 'string', placeholder: 'name', description: 'Who decided; the Git user.name of the repository by default.' },
    { name: 'json', type: 'boolean', default: false, description: 'Emit the sdlc-cli-work-item-decision/v1 JSON response.' },
  ],
  examples: [
    "sdlc work-item reject --work-item WI-0001 --reason 'Outside the scope.'",
    "sdlc work-item reject --work-item WI-0001 --reason 'BOUND-2 excludes it.' --clause BOUND-2 --by Owner --json",
  ],
  exitStatuses: [
    { code: 0, description: 'The decision was recorded and committed, or the same decision was already recorded and nothing was committed.' },
    {
      code: 1,
      description: '--work-item or --reason is missing, empty or malformed, --work-item, --reason or --by was given twice, a --clause is unknown, repeated or given without guidelines, the guidelines on master do not validate, there is no name to record, the work item has no request on master, has work-item.json there, is withdrawn, or has a planning branch, the request is not valid, the decision cannot be committed, or an option or argument is not recognized.',
    },
  ],
};

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/** The values of a repeatable option, in the given order. */
function listOption(value: unknown): string[] {
  return value === undefined ? [] : (Array.isArray(value) ? value : [value]).map(String);
}

export default function createWorkItemRejectCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'work-item reject',
    describe: HELP.summary,
    help: HELP,
    builder: (argv) => registerDocumentedOptions(argv, HELP.options),
    handler: async (argv) => {
      if (Array.isArray(argv.workItem)) throw new DiscoveryError('Duplicate --work-item option.');
      if (Array.isArray(argv.reason)) throw new DiscoveryError('Duplicate --reason option.');
      if (Array.isArray(argv.by)) throw new DiscoveryError('Duplicate --by option.');
      if (typeof argv.workItem !== 'string' || typeof argv.reason !== 'string') throw new DiscoveryError(renderUsage(HELP));
      const clauses = listOption(argv.clause);
      const context = await resolveCommandContext(undefined);
      const report = await recordWorkItemDecision(context.repositoryRoot, {
        workItemId: argv.workItem,
        decision: 'rejected',
        reason: argv.reason,
        clauses,
        by: optionalString(argv.by),
      });
      if (argv.json === true) console.log(JSON.stringify(report, null, 2));
      else if (report.changed) console.log(`Rejected ${report.workItemId} on master in ${report.path} (${report.commit}).`);
      else console.log(`${report.workItemId} is already rejected on master with this reason and these clauses; nothing was committed.`);
      return 0;
    },
  };
}
