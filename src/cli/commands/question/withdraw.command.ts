import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { registerDocumentedOptions } from '../../help.js';
import { parseRecordOptions, transitionOutput, withdrawQuestion, withLockExit } from '../../../core/human-question-write.js';
import { QUESTION_WITHDRAW_SCHEMA } from '../../../core/human-questions.js';
import { resolveCommandContext } from '../../../core/operative-root.js';

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'question withdraw',
  summary: 'Withdraw an open or answered question of the human-questions inbox: it no longer applies.',
  description: [
    'Changes one open or answered entry to withdrawn and records the withdrawal (who, the time of writing, and the reason); no other field changes, and an entry in another state is refused. It commits only that entry file to the primary branch with the subject "<id>: withdraw: <title>", from the main checkout and under the main-checkout lock, as question ask does, and prints the id, the new state, and the commit.',
  ],
  options: [
    { name: 'question', type: 'string', placeholder: 'question', description: 'Question ID, HQ- and at least four digits.', required: true },
    { name: 'by', type: 'string', placeholder: 'by', description: 'Who withdraws the question: an agent name, or user.', required: true },
    { name: 'reason', type: 'string', placeholder: 'reason', description: 'Why the question no longer applies.', required: true },
    { name: 'json', type: 'boolean', default: false, description: 'Emit the cli-question-withdraw/v1 JSON response: the updated entry and the commit.' },
  ],
  examples: [
    'sdlc question withdraw --question HQ-0003 --by sdlc-claude-entry --reason \'The work item was merged.\'',
    'sdlc question withdraw --question HQ-0003 --by user --reason \'No longer needed.\' --json',
  ],
  exitStatuses: [
    { code: 0, description: 'The withdrawal was recorded and committed.' },
    { code: 1, description: '--question, --by, or --reason is missing, malformed, or empty, the question is not in the inbox or is not open or answered, an option is given twice, the repository has no master or main branch, the commit cannot be made (the tip kept moving after three retries, or the main checkout could not stage the entry, which is rolled back), or an option or argument is not recognized.' },
    { code: 2, description: 'Another holder has the main-checkout lock: nothing was written, and one line names the holder.' },
  ],
};

export default function createQuestionWithdrawCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'question withdraw',
    describe: HELP.summary,
    help: HELP,
    builder: (argv) => registerDocumentedOptions(argv, HELP.options),
    handler: async (argv) => {
      const options = parseRecordOptions({ question: argv.question, by: argv.by, reason: argv.reason }, 'reason');
      const context = await resolveCommandContext();
      return withLockExit(async () => {
        const result = await withdrawQuestion(context.repositoryRoot, options);
        if (argv.json === true) console.log(JSON.stringify({ schema: QUESTION_WITHDRAW_SCHEMA, question: result.question, commit: result.commit }, null, 2));
        else console.log(transitionOutput(result).join('\n'));
        return 0;
      });
    },
  };
}
