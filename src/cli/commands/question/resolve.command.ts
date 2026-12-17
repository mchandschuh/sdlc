import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { registerDocumentedOptions } from '../../help.js';
import { parseRecordOptions, resolveQuestion, transitionOutput, withLockExit } from '../../../core/human-question-write.js';
import { QUESTION_RESOLVE_SCHEMA } from '../../../core/human-questions.js';
import { resolveCommandContext } from '../../../core/operative-root.js';

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'question resolve',
  summary: 'Resolve an answered question of the human-questions inbox: its answer was carried out, or needed nothing more.',
  description: [
    'Changes one answered entry to resolved and records the resolution (who, the time of writing, and the outcome); no other field changes, and an entry in another state is refused. It commits only that entry file to the primary branch with the subject "<id>: resolve: <title>", from the main checkout and under the main-checkout lock, as question ask does, and prints the id, the new state, and the commit.',
  ],
  options: [
    { name: 'question', type: 'string', placeholder: 'question', description: 'Question ID, HQ- and at least four digits.', required: true },
    { name: 'by', type: 'string', placeholder: 'by', description: 'Who carried out the answer: an agent name, or user.', required: true },
    { name: 'outcome', type: 'string', placeholder: 'outcome', description: 'What was done, for example the commit or the state-script command.', required: true },
    { name: 'json', type: 'boolean', default: false, description: 'Emit the cli-question-resolve/v1 JSON response: the updated entry and the commit.' },
  ],
  examples: [
    'sdlc question resolve --question HQ-0003 --by sdlc-claude-entry --outcome \'Merged as is in commit 0123abc.\'',
    'sdlc question resolve --question HQ-0003 --by user --outcome \'Done by hand.\' --json',
  ],
  exitStatuses: [
    { code: 0, description: 'The resolution was recorded and committed.' },
    { code: 1, description: '--question, --by, or --outcome is missing, malformed, or empty, the question is not in the inbox or is not answered, an option is given twice, the repository has no master or main branch, the commit cannot be made (the tip kept moving after three retries, or the main checkout could not stage the entry, which is rolled back), or an option or argument is not recognized.' },
    { code: 2, description: 'Another holder has the main-checkout lock: nothing was written, and one line names the holder.' },
  ],
};

export default function createQuestionResolveCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'question resolve',
    describe: HELP.summary,
    help: HELP,
    builder: (argv) => registerDocumentedOptions(argv, HELP.options),
    handler: async (argv) => {
      const options = parseRecordOptions({ question: argv.question, by: argv.by, outcome: argv.outcome }, 'outcome');
      const context = await resolveCommandContext();
      return withLockExit(async () => {
        const result = await resolveQuestion(context.repositoryRoot, options);
        if (argv.json === true) console.log(JSON.stringify({ schema: QUESTION_RESOLVE_SCHEMA, question: result.question, commit: result.commit }, null, 2));
        else console.log(transitionOutput(result).join('\n'));
        return 0;
      });
    },
  };
}
