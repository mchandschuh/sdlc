# Request acceptance: checking a request before it is planned

Requests come from many places today: you, people working in another
repository (`sdlc --repository <name> work-item new`), and agents of this or
any other repository, whose request drafts are filed once the user approves
them (WI-0232). Every filed request goes
straight to planning: the dispatch classification gives every request-only
work item the stage `plan` (`src/core/work-item-dispatch.ts`,
`.claude/scripts/sdlc-dispatch-preview.mjs`). Nothing asks whether the
repository *should* do what the request asks.

These documents design an **acceptance stage** that asks that question, and
plan the work items that build it. Written for WI-0154. They change no
command, schema, hook, agent definition or script; the work items listed in
[implementation-plan.md](implementation-plan.md) do.

## The idea in five sentences

1. You, the repository owner, write down what the repository is for: its
   **vision**, its **scope**, its **bounds**, its **constraints** and its
   **roadmap**, in one committed file, `.docs/repository-guidelines.md`.
2. Every new request is checked against that file **after it is filed and
   before it is planned**.
3. A request inside the guidelines is **accepted** and goes on to planning,
   exactly as every request does today.
4. A request outside the scope or the bounds is **rejected**: the reason and the
   clauses it breaks are recorded in the request, and it is never planned.
5. When the guidelines do not decide, you decide; and you can overturn any
   decision at any time.

```text
            filed request (written)
                     |
                     v
           +-------------------+
           |  acceptance stage |  checks the request against
           |  (stage "accept") |  .docs/repository-guidelines.md
           +-------------------+
              |      |       |
      accepted|      |       |rejected (reason + clauses recorded)
              |      |       v
              |      |    never planned; `reconsider` returns it to "written"
              |      |
              |      +--> undecided: the owner decides
              v
     planning (stage "plan"), then planned, active, complete as today
```

The stage is off until you turn it on, so nothing changes for a repository
that has no guidelines.

## Where to start

| If you want to | Read |
| --- | --- |
| Understand when a request is checked, against what, by whom, and what each outcome does | [stage.md](stage.md) |
| Write, publish, maintain and evolve your repository's guidelines, and see the current and future vision and roadmap at a glance | [guidelines.md](guidelines.md) |
| Copy a starting file for `.docs/repository-guidelines.md`, and see a filled-in example | [guidelines-template.md](guidelines-template.md) |
| See the work items that implement the stage, their order, and their identifiers | [implementation-plan.md](implementation-plan.md) |

## Adopting the stage in a repository (once it is implemented)

1. Copy the template from [guidelines-template.md](guidelines-template.md) to
   `.docs/repository-guidelines.md`, fill in each section, and commit it on the
   primary branch.
2. Check it with `sdlc guidelines validate`, and read it back with
   `sdlc guidelines show` (current) and `sdlc guidelines show --future`.
3. Turn the stage on: set `"acceptance": "on"` in the repository's
   `.claude/sdlc-orchestrator.json`.
4. From then on, review rejected requests now and then with
   `sdlc work-item list --status rejected`, and answer the requests the
   acceptor could not decide.

Writing the guidelines is your decision alone. These documents describe how
the file is laid out and used; they decide no repository's vision, scope,
bounds, constraints or roadmap, this repository's included. The example in
[guidelines-template.md](guidelines-template.md) is marked as an example.

## Words used in these documents

| Word | Meaning |
| --- | --- |
| Request | A filed `work-item-request.md` on the primary branch, before planning gives it a `work-item.json`. `work-item list` shows it as `written`. |
| Owner | The person who decides what the repository is for, named in the guidelines file. |
| Guidelines | `.docs/repository-guidelines.md`: vision, scope, bounds, constraints and roadmap, with a version number. |
| Clause | One numbered entry of the guidelines, such as `BOUND-2`, that a decision can cite. |
| Acceptor | Whoever performs the check: the `sdlc-request-acceptor` agent under the orchestrator, or the owner with `sdlc work-item accept` and `reject`. |
| Decision | `accepted` or `rejected`, with its reason, clauses, guidelines version, decider and time, recorded in the request's front matter. |
