import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { registerDocumentedOptions } from '../../help.js';
import { resolveCommandContext } from '../../../core/operative-root.js';
import { classifyWorkItems, formatDispatchReport, recordedAcceptance } from '../../../core/work-item-dispatch.js';
import { registeredRepositories } from '../../../core/repository-registry.js';

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'work-item dispatch',
  summary: 'Classify every open work item into the stage that needs an agent next.',
  description: [
    'Reads only committed work-item and task records, on the primary branch and on each work item\'s context branch, never a working tree or the index, and writes nothing. It prints one line per open work item: its ID, its stage (accept, plan, implement, review, rework, integrate, needs-user, blocked, in-progress, or other), its review round when it has one, and the reason. Without an open work item it prints "No open work items." The stage accept classifies a request without a decision while the acceptance setting of the recorded orchestrator configuration (sdlc-orchestrator/config.json in the Git common directory) is "on"; the setting is off when that file is missing or does not set it.',
    'A request-only work item is blocked while a work item its request declares has no work-item.json on the primary branch of its repository; one of another repository is held with the cause not planned, missing, or repository unavailable, and is needs-user when its request there is withdrawn or rejected or when requests across repositories wait for each other in a cycle. Reasons name a dependency on another repository as <repository>/<WI>.',
  ],
  options: [
    { name: 'json', type: 'boolean', default: false, description: 'Emit the sdlc-cli-work-item-dispatch/v1 JSON response.' },
  ],
  examples: [
    'sdlc work-item dispatch',
    'sdlc work-item dispatch --json',
  ],
  exitStatuses: [
    { code: 0, description: 'The open work items were classified and printed.' },
    { code: 1, description: 'The current directory is not inside a Git repository, or an option or argument is not recognized.' },
  ],
};

export default function createWorkItemDispatchCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'work-item dispatch',
    describe: HELP.summary,
    help: HELP,
    builder: (argv) => registerDocumentedOptions(argv, HELP.options),
    handler: async (argv) => {
      const context = await resolveCommandContext();
      // The repository registry (the configuration's map while the registry file does not exist) lets dispatch read dependencies on other repositories' work items.
      const report = await classifyWorkItems(context.repositoryRoot, { repositories: await registeredRepositories(context.config?.repositories), acceptance: await recordedAcceptance(context.repositoryRoot) });
      if (argv.json === true) console.log(JSON.stringify(report, null, 2));
      else console.log(formatDispatchReport(report).join('\n'));
      return 0;
    },
  };
}
