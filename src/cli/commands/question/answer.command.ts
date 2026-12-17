import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { registerDocumentedOptions } from '../../help.js';
import { answerOutput, answerQuestion, parseAnswerOptions, withLockExit } from '../../../core/human-question-write.js';
import { QUESTION_ANSWER_SCHEMA } from '../../../core/human-questions.js';
import { resolveCommandContext } from '../../../core/operative-root.js';

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'question answer',
  summary: 'Answer an open question of the human-questions inbox with one of its options or with free text.',
  synopsis: '--question <question> (--option <option> [--text <text>] | --text <text>) [--via <cli|dispatcher>] [--json]',
  description: [
    'Changes one open entry to answered and records the answer: the chosen option (null for a free-text answer), the text, the action of the option (the other action of the entry for a free-text answer), by user, via, and the time of writing; no other field changes. It commits only that entry file to the primary branch with the subject "<id>: answer: <title>", from the main checkout and under the main-checkout lock, as question ask does. A free-text answer is refused unless the entry allows it.',
    'The first line of the output is "Answered <id> with <option> (<action kind>). Carried out by: <executor>.", with "free text" in place of the option for a free-text answer; the second names the commit.',
  ],
  options: [
    { name: 'question', type: 'string', placeholder: 'question', description: 'Question ID, HQ- and at least four digits.', required: true },
    { name: 'option', type: 'string', placeholder: 'option', description: 'The id of one of the options of the question, a capital letter.', requiredWhen: '--text is not given' },
    { name: 'text', type: 'string', placeholder: 'text', description: 'The user\'s words: optional with --option, and the whole answer without it.', requiredWhen: '--option is not given' },
    { name: 'via', type: 'string', placeholder: 'via', default: 'cli', description: 'How the answer reached the inbox: cli, or dispatcher when the dispatcher records an answer the user wrote in its session.' },
    { name: 'json', type: 'boolean', default: false, description: 'Emit the cli-question-answer/v1 JSON response: the updated entry and the commit.' },
  ],
  examples: [
    'sdlc question answer --question HQ-0003 --option A',
    'sdlc question answer --question HQ-0003 --option A --text \'Merge as is, track FIND-009 separately.\' --json',
    'sdlc question answer --question HQ-0003 --text \'Something else.\' --via dispatcher',
  ],
  exitStatuses: [
    { code: 0, description: 'The answer was recorded and committed.' },
    { code: 1, description: '--question is missing or malformed, the question is not in the inbox or is not open, neither --option nor --text is given or the text is empty, the option does not exist, a free-text answer is given for an entry that does not allow it, --via is not cli or dispatcher, an option is given twice, the repository has no master or main branch, the commit cannot be made (the tip kept moving after three retries, or the main checkout could not stage the entry, which is rolled back), or an option or argument is not recognized.' },
    { code: 2, description: 'Another holder has the main-checkout lock: nothing was written, and one line names the holder.' },
  ],
};

export default function createQuestionAnswerCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'question answer',
    describe: HELP.summary,
    help: HELP,
    builder: (argv) => registerDocumentedOptions(argv, HELP.options),
    handler: async (argv) => {
      const options = parseAnswerOptions({ question: argv.question, option: argv.option, text: argv.text, via: argv.via });
      const context = await resolveCommandContext();
      return withLockExit(async () => {
        const result = await answerQuestion(context.repositoryRoot, options);
        if (argv.json === true) console.log(JSON.stringify({ schema: QUESTION_ANSWER_SCHEMA, question: result.question, commit: result.commit }, null, 2));
        else console.log(answerOutput(result).join('\n'));
        return 0;
      });
    },
  };
}
