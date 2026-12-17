import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { registerDocumentedOptions } from '../../help.js';
import { askOutput, askQuestion, parseAskOptions, withLockExit } from '../../../core/human-question-write.js';
import { QUESTION_ASK_SCHEMA } from '../../../core/human-questions.js';
import { resolveCommandContext } from '../../../core/operative-root.js';

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'question ask',
  summary: 'Ask a question of the human-questions inbox: write a new open entry and commit it to the primary branch.',
  synopsis: '--agent <agent> --stage <stage> [--round <n>] [--work-item <id>] [--priority <priority>] --title <title> --text <text | file path> --option <label>=<action json>... [--allow-other --other-action <action json>] [--recommend <option> --because <reason>] [--blocks <id>]... [--no-blocks] [--key <key>] [--json]',
  description: [
    'Allocates the id HQ-#### (one more than the highest entry file on the primary branch, HQ-0001 for an empty inbox), validates the entry against human-question/v1 before anything is written, and commits only .docs/human-questions/<id>.json with the subject "<id>: question: <title>". Whatever directory it runs in, it finds the main checkout (the first entry of git worktree list), writes the file there, and commits from there with an isolated index and a compare-and-swap on the tip it read; a moved tip is read again and retried up to three times, and a failure changes nothing. It holds the main-checkout lock of the orchestrator while it writes and exits 2 with one line naming the holder when another holder has it.',
    'Each --option is "<label>=<action json>": the label is the text before the first =, and the action is a JSON object whose kind is one of continue, clear-flag, restart-planning, release-claim, unlock (with lock), merge-as-is (with openFindings), close (with reason, and optionally duplicateOf), steward (with proposal) and user; the options get the ids A, B, ... in the order given. --allow-other lets the user answer with free text and needs --other-action. --blocks defaults to the --work-item, and --no-blocks makes the question non-blocking. A --key that an open or answered entry already has writes nothing and prints that entry, with exit status 0.',
  ],
  options: [
    { name: 'agent', type: 'string', placeholder: 'agent', description: 'The agent that asks: sdlc-planner, sdlc-strategy-reviewer, sdlc-implementer, sdlc-reviewer, sdlc-scope-request-reviewer, sdlc-integrator, sdlc-steward, or sdlc-claude-entry for the dispatcher.', required: true },
    { name: 'stage', type: 'string', placeholder: 'stage', description: 'The dispatch stage the asker was started for, for example review, or needs-user or dispatch for a question of the dispatcher.', required: true },
    { name: 'round', type: 'string', placeholder: 'n', description: 'The round of the asker\'s prompt, a positive integer; null in the entry when omitted.' },
    { name: 'work-item', type: 'string', placeholder: 'id', description: 'The work item the question is about; null in the entry when omitted.' },
    { name: 'priority', type: 'string', placeholder: 'priority', description: 'The priority of the question: urgent, high, medium, low, or nit; by default the priority of the work item on the primary branch, otherwise medium.' },
    { name: 'title', type: 'string', placeholder: 'title', description: 'One line that states the question.', required: true },
    { name: 'text', type: 'string', placeholder: 'text | file path', description: 'The question in Markdown, or the path of a file that contains it.', required: true },
    { name: 'option', type: 'string', placeholder: 'label>=<action json', repeatable: true, description: 'One choice, as <label>=<action json>, for example \'Go on={"kind":"continue"}\'; given at least once.', required: true },
    { name: 'allow-other', type: 'boolean', default: false, description: 'Let the user answer with free text; requires --other-action.' },
    { name: 'other-action', type: 'string', placeholder: 'action json', description: 'The action of a free-text answer, for example \'{"kind":"user"}\'; requires --allow-other.' },
    { name: 'recommend', type: 'string', placeholder: 'option', description: 'The id of the recommended option; requires --because.' },
    { name: 'because', type: 'string', placeholder: 'reason', description: 'Why the option is recommended; requires --recommend.' },
    { name: 'blocks', type: 'string', placeholder: 'id', repeatable: true, description: 'A work item the question holds while it is open; by default the --work-item.' },
    { name: 'no-blocks', type: 'boolean', default: false, description: 'Make the question non-blocking, so it holds no work item; cannot be combined with --blocks.' },
    { name: 'key', type: 'string', placeholder: 'key', description: 'A deduplication key: an open or answered entry with the key is returned, and nothing is written.' },
    { name: 'json', type: 'boolean', default: false, description: 'Emit the cli-question-ask/v1 JSON response: the entry and the commit, null when an existing entry is returned.' },
  ],
  examples: [
    'sdlc question ask --agent sdlc-reviewer --stage review --title Merge? --text Why. --option \'Merge={"kind":"user"}\'',
    'sdlc question ask --agent sdlc-steward --stage steward --no-blocks --title A? --text q.md --option \'Y={"kind":"user"}\'',
  ],
  exitStatuses: [
    { code: 0, description: 'The question was written and committed, or an open or answered entry with the --key exists and was printed.' },
    { code: 1, description: 'A required option is missing or an option is given twice, a value is invalid (an agent, stage, round, priority, or work item, an --option without = or with an action that is not JSON, outside the closed list of kinds, or without its parameters, --allow-other without --other-action or the reverse, --recommend naming no option or without --because, --blocks with --no-blocks), the entry does not validate, the repository has no master or main branch, the entry or the commit cannot be written (the tip kept moving after three retries, or the main checkout could not stage the entry, which is rolled back), or an option or argument is not recognized.' },
    { code: 2, description: 'Another holder has the main-checkout lock: nothing was written, and one line names the holder.' },
  ],
};

export default function createQuestionAskCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'question ask',
    describe: HELP.summary,
    help: HELP,
    // --no-blocks is an option of its own here: yargs must not read it as the negation of --blocks.
    builder: (argv) => registerDocumentedOptions(argv, HELP.options).parserConfiguration({ 'boolean-negation': false }),
    handler: async (argv) => {
      const options = await parseAskOptions({
        agent: argv.agent,
        stage: argv.stage,
        round: argv.round,
        workItem: argv.workItem,
        priority: argv.priority,
        title: argv.title,
        text: argv.text,
        option: argv.option,
        allowOther: argv.allowOther,
        otherAction: argv.otherAction,
        recommend: argv.recommend,
        because: argv.because,
        blocks: argv.blocks,
        noBlocks: argv.noBlocks,
        key: argv.key,
      });
      const context = await resolveCommandContext();
      return withLockExit(async () => {
        const result = await askQuestion(context.repositoryRoot, options);
        if (argv.json === true) console.log(JSON.stringify({ schema: QUESTION_ASK_SCHEMA, question: result.question, commit: result.commit }, null, 2));
        else console.log(askOutput(result).join('\n'));
        return 0;
      });
    },
  };
}
