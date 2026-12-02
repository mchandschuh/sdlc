import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { registerDocumentedOptions, renderUsage } from '../../help.js';
import { DiscoveryError } from '../../../core/discovery.js';
import { formatQuestionShow, QUESTION_SHOW_SCHEMA, readQuestion } from '../../../core/human-questions.js';
import { resolveCommandContext } from '../../../core/operative-root.js';

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'question show',
  summary: 'Show one question of the human-questions inbox with its options, answer, resolution, and withdrawal.',
  description: [
    'Reads .docs/human-questions/<question>.json from the committed tree of the primary branch, never from a working tree, and writes nothing. It prints the id, state, and title; the origin (agent, stage, round, work item, priority, asked-at time); the work items the question blocks; the text; each option as "<id>. <label>" with its description and "-> <action kind>" with who carries it out; whether free text is allowed and its action; the recommendation; and, when present, the answer, the resolution, and the withdrawal. For an open question the last line names the command that answers it.',
  ],
  options: [
    { name: 'question', type: 'string', placeholder: 'question', description: 'Question ID, HQ- and at least four digits.', required: true },
    { name: 'json', type: 'boolean', default: false, description: 'Emit the cli-question-show/v1 JSON response, with the entry under question.' },
  ],
  examples: [
    'sdlc question show --question HQ-0003',
    'sdlc question show --question HQ-0003 --json',
  ],
  exitStatuses: [
    { code: 0, description: 'The question was printed.' },
    { code: 1, description: '--question is missing, malformed, or given twice, the question is not in the inbox, its entry is not valid, the repository has no master or main branch, or an option or argument is not recognized.' },
  ],
};

export default function createQuestionShowCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'question show',
    describe: HELP.summary,
    help: HELP,
    builder: (argv) => registerDocumentedOptions(argv, HELP.options),
    handler: async (argv) => {
      if (Array.isArray(argv.question)) throw new DiscoveryError('Duplicate --question option.');
      if (typeof argv.question !== 'string' || argv.question.length === 0) throw new DiscoveryError(renderUsage(HELP));
      const context = await resolveCommandContext();
      const question = await readQuestion(context.repositoryRoot, argv.question);
      if (argv.json === true) console.log(JSON.stringify({ schema: QUESTION_SHOW_SCHEMA, question }, null, 2));
      else console.log(formatQuestionShow(question).join('\n'));
      return 0;
    },
  };
}
