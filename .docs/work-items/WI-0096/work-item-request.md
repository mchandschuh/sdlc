# Record token usage and duration for every agent run

## Observed need

Found by the process review of 2026-11-29 in the sdlc repository, from the orchestrator event log
(`<git-common-dir>/sdlc-orchestrator/events.jsonl`) and the subagent transcripts of its dispatcher sessions.

On 2026-11-28T20:17:48Z the user asked in the dispatcher session for metrics: the token usage of each
agent, each task and each work item, compared against complexity ratings, so that time and cost sinks can
be found and reduced. Nothing records these numbers today:

- The event log has 105 `agent-finished` events. 8 of them (20:18:08Z to 20:57:05Z on 2026-11-28) carry
  `tokens=<n> duration_ms=<n>`, typed by the dispatcher into the free-text `detail`. The other 97 carry
  no usage, including every event of the three later dispatcher sessions.
- The `tokens` figure is the context size of the run's last turn, not what the run consumed. The
  WI-0062 implementer event (20:57:05Z) says `tokens=404248`. Its transcript has 173 model turns with
  183,699 output tokens, 800,084 cache-creation input tokens and 37,137,796 cache-read input tokens.
- Runs cut off when a dispatcher session ends leave no event at all: 8 runs at 00:10:19Z and 1 run at
  00:31:41Z on 2026-11-29.

To measure cost for the review, the steward derived the numbers by hand from 129 subagent transcripts
(2026-11-28T17:05Z to 2026-11-29T00:38Z). Every transcript,
`~/.claude/projects/<project>/<session>/subagents/agent-<id>.jsonl`, holds `message.usage` for each model
turn, and `agent-<id>.meta.json` names the agent type. What the numbers showed, and what a record would
show without that work:

| Agent | Runs | Minutes | Output tokens | Cache-read input tokens |
| --- | --- | --- | --- | --- |
| implementer | 25 | 324 | 1,319,006 | 200,878,553 |
| planner | 28 | 232 | 1,066,818 | 104,898,669 |
| reviewer | 26 | 186 | 742,985 | 108,716,232 |
| strategy reviewer | 14 | 70 | 306,790 | 27,338,920 |
| integrator | 29 | 40 | 112,502 | 8,505,609 |

- Planning (planner and strategy reviewer) used more output tokens than implementation for every work
  item that was planned and reached implementation by 2026-11-29T00:32Z: WI-0060 319,761 against 237,549; WI-0062 225,845 against
  183,699; WI-0063 270,857 against 58,670; WI-0064 140,766 against 59,849.
- 10 finished re-reviews used 282,263 output tokens in 67 minutes; the 10 finished first reviews used
  374,484 in 100 minutes.
- By 00:38Z WI-0044 had used 16 runs (7 by reviewers) and 268,241 output tokens and was not merged.

## Required behavior

Every agent run the dispatcher starts gets a structured record, produced by code and not typed by the
dispatcher: work item, task when the stage has one, stage, round, agent, model, start and end time,
duration, number of model turns, output tokens, and input tokens split into uncached, cache-creation and
cache-read. A run that was cut off is recorded as unfinished with what it used up to then.

A read-only command reports the records as JSON, per run and summed per agent, per stage and per work
item, with the work item's recorded planning tier beside its totals.

## Scope limits

Read only the usage numbers, model, timestamps and the sdlc prompt header (work item, stage, round) from a
transcript; never copy or print any other transcript content. No cost in currency, no budget or limit, and
no change to which model or agent runs. Claims, releases and locks stay as they are. Tests use fixture
transcripts in temporary directories, never real transcripts or the repository's live orchestrator state.
