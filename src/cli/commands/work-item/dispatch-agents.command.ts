import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { registerDocumentedOptions } from '../../help.js';
import { resolveCommandContext } from '../../../core/operative-root.js';
import { classifyRepositoryAgents, formatAgentsReport } from '../../../core/work-item-dispatch-agents.js';

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'work-item dispatch agents',
  summary: 'Classify every work item and list the agents to start now, with their prompts.',
  description: [
    'Carries everything the sdlc dispatcher (sdlc-claude-entry) reads: every open work item with the stage that needs an agent next, including the stages that come from the orchestrator state (planning-branch and strategy-review stages, scope-request-review, re-review, resume, and needs-user flags); the claims, locks, attention entries and counts; and the `start` list, the exact agents to start now with their prompts, models and rounds after the configured caps, urgent caps, claims and locks. The review-round and strategy-round limits are those of the repository\'s effective configuration.',
    'Reads only committed Git objects (the primary branch, each planning branch and each context branch), the orchestrator state in the Git common directory, and the configuration, steward state and steward lock of the sdlc checkout this CLI runs from. It writes nothing: a changed configuration file is not stored and no event is logged. Without --json it prints one line per start entry and one line per work item or attention entry whose stage is needs-user.',
  ],
  options: [
    { name: 'json', type: 'boolean', default: false, description: 'Emit the sdlc-cli-work-item-dispatch-agents/v1 JSON response.' },
  ],
  examples: [
    'sdlc work-item dispatch agents',
    'sdlc work-item dispatch agents --json',
  ],
  exitStatuses: [
    { code: 0, description: 'The work items were classified and printed, also when some of them need the user.' },
    { code: 1, description: 'The current directory is not inside a Git repository, or an option or argument is not recognized.' },
  ],
};

export default function createWorkItemDispatchAgentsCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'work-item dispatch agents',
    describe: HELP.summary,
    help: HELP,
    builder: (argv) => registerDocumentedOptions(argv, HELP.options),
    handler: async (argv) => {
      const context = await resolveCommandContext();
      const report = classifyRepositoryAgents(context.repositoryRoot);
      if (argv.json === true) console.log(JSON.stringify(report, null, 2));
      else for (const line of formatAgentsReport(report)) console.log(line);
      return 0;
    },
  };
}
