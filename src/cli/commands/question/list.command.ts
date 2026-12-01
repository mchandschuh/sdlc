import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { registerDocumentedOptions } from '../../help.js';
import { formatQuestionList, listQuestions, parseQuestionListOptions } from '../../../core/human-questions.js';
import { resolveCommandContext } from '../../../core/operative-root.js';

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'question list',
  summary: 'List the questions of the human-questions inbox, open ones by default.',
  description: [
    'Reads every .docs/human-questions/HQ-*.json from the committed tree of the primary branch, never from a working tree, so every checkout and worktree lists the same inbox, and writes nothing. Entries are ordered by priority (urgent first), then asked-at time, then question id. Each question prints as one line with its id, priority, work item, agent, stage and round, asked-at time, state, and the work items it blocks, followed by its title, and a count line ends the output; with no match it prints "No <state> questions." and exits 0. An entry that is not valid is a finding naming its path, printed on stderr, and the command exits 1; the other entries are still listed.',
  ],
  options: [
    { name: 'state', type: 'string', placeholder: 'state', description: 'List the questions in this state: open (the default), answered, resolved, withdrawn, or all.' },
    { name: 'work-item', type: 'string', placeholder: 'work-item', description: 'List only the questions asked about this work item or blocking it.' },
    { name: 'json', type: 'boolean', default: false, description: 'Emit the cli-question-list/v1 JSON response.' },
  ],
  examples: [
    'sdlc question list',
    'sdlc question list --state all --work-item WI-0051',
    'sdlc question list --state answered --json',
  ],
  exitStatuses: [
    { code: 0, description: 'The questions were listed, or none matched, without findings.' },
    { code: 1, description: 'An inbox entry is not valid, --state is not one of the accepted values, --work-item is malformed, an option is repeated, an option or argument is not recognized, or the repository has no master or main branch.' },
  ],
};

export default function createQuestionListCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'question list',
    describe: HELP.summary,
    help: HELP,
    builder: (argv) => registerDocumentedOptions(argv, HELP.options),
    handler: async (argv) => {
      const options = parseQuestionListOptions({ state: argv.state, workItem: argv.workItem });
      const context = await resolveCommandContext();
      const { report, selected } = await listQuestions(context.repositoryRoot, options);
      if (argv.json === true) console.log(JSON.stringify(report, null, 2));
      else {
        console.log(formatQuestionList(selected, options.state).join('\n'));
        for (const finding of report.findings) console.error(`Finding: ${finding}`);
      }
      return report.findings.length === 0 ? 0 : 1;
    },
  };
}
