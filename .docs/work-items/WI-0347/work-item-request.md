---
title: Have agents maintain and consult INDEX.md at the repository root for finding things, from code areas to research, documentation, concepts, guidelines and vision
priority: high
authoredBy: sdlc owner
fromRepository: sdlc
---


## Observed need

Observed in the sdlc repository on 2026-12-19, on `master` at 43de4448.

- No maintained file says where things are found. Besides `.docs/work-items/`, `.docs/` holds 11 Markdown
  documents, 7 directories and `work-item-dependents.json`. The nearest thing to a list is
  `.docs/roadmaps/2026-12-01/README.md`, which names 10 of the 11 documents as sources of its proposals (not
  `work-item-scoring.md`); it is a dated proposal that later work does not update, and it is not keyed by topic.
- The repository has no `CLAUDE.md` and no `AGENTS.md`. `README.md` (948 lines) and `SKILL.md` describe the
  installation, the CLI and the process, and cite individual documents where a section needs one; neither lists
  the documents or the code areas.
- The 13 agent definitions in `.claude/agents/` name only fixed `.docs/` paths: the work-item records,
  `repository-guidelines.md`, `work-item-scoring.md`, `work-item-dependents.json`, `process-reviews/` and
  `work-item-request-acceptance/stage.md`. None tells an agent how to find anything else.
- Inference, not an observed failure: an agent that needs to know whether something is already researched or
  decided has to search by file name and text each time, and a document that does not contain the words searched
  for can be missed. Requests already carry such pointers by hand: WI-0344 names WI-0244 to read first and seven
  more related work items, and WI-0270 names four documents of `.docs/work-item-request-acceptance/`.
- The agent definitions ship with the bundle to every bound repository, so the same holds there.

Guidelines: `sdlc guidelines show --all` reports `.docs/repository-guidelines.md does not exist in the committed
tree of branch master.` The sdlc repository has no guidelines file, so no scope clause can be named.

Related, to read before planning: roadmap 2026-12-01, request 0602 ("A pre-planning context step and report for
the planner, checked by the strategy reviewer"), not filed as a work item on 2026-12-19, and
`.docs/planning-context-methodology.md`. That step finds the tests, open work items and dependents tied to the
code a plan changes, per work item, in a report under `.docs/work-items/<ID>/`. This request is a standing index
of the repository. Do not repeat that step here.

## Required behavior

1. **`INDEX.md` at the repository root.** The index document of a repository is the file `INDEX.md` in its root
   directory, the same well-known place in every repository sdlc is bound to. A repository without `INDEX.md` is
   valid: agents then work as they do today.
2. **What an entry is.** An entry is keyed by what a reader looks for (a topic, concept or question), not by file
   name. It gives the path, the section when the document is long, one line on what is found there, and a kind.
   The kinds cover at least: code area (a directory or module and what it is responsible for), research, design
   or concept reference, guideline or process rule, vision or roadmap, and user documentation. One document may
   have several entries; one topic may point to several documents.
3. **A section in SKILL.md.** sdlc's `SKILL.md`, the file that is installed with the bundle and that agents load,
   gains a section on the index, so that an agent that starts looking for something knows that the index exists
   and where it is. The section states:
   - that the index is `INDEX.md` in the repository root, and what it holds (the entry form and the kinds);
   - the lookup rule: look in `INDEX.md` before searching the repository, and treat a missing entry as "not
     indexed", never as "does not exist";
   - the maintenance rule: a work item that adds, moves, renames, removes or substantially changes the subject of
     an indexed document or code area updates `INDEX.md` in the same commit; the planner puts `INDEX.md` in the
     task's `ownedPaths` whenever the plan touches one, so no scope request is needed for it; the reviewer checks
     that the index matches the change, and a missing or stale entry is a finding; an agent that finds a stale or
     missing entry outside its own work item reports it and does not edit outside its `ownedPaths`.
4. **Agent definitions follow the section.** The definition of every sdlc agent that reads repository documents or
   changes indexed ones (at least planner, strategy reviewer, implementer, reviewer, steward, stability improver
   and request acceptor) names `INDEX.md` and the rule of the SKILL.md section that applies to its role, so that
   the agent meets the index without having to find the section first.
5. **README.md points to the index.** The `README.md` in the root of the sdlc repository points to `INDEX.md`,
   near its top. The SKILL.md section says that the root `README.md` of a repository that has an `INDEX.md` points
   to it.
6. **No rebase conflicts by design.** Two work items that each add or change entries must not conflict on a
   rebase (compare WI-0326: a conflicted rebase costs a re-review). `INDEX.md` stays the one well-known entry
   point; the planner chooses how entries are laid out in it, or in files it links to, to achieve this.
7. **An initial `INDEX.md` for the sdlc repository** that covers `README.md`, `SKILL.md`, everything under
   `.docs/` other than `.docs/work-items/`, and the code areas (`src/`, `scripts/`, `schemas/`, `.claude/`,
   `tests/`, `config/`), with every entry checked against what it points to.

## Scope limits

- Instructions and the index only: no command, schema, hook or guard rule. A deterministic check that the index's
  paths exist is a separate, later request, introduced as a CLI command first.
- The index does not list individual work items, CLI commands, source files or symbols: `sdlc work-item list`,
  `sdlc --help` and the code remain the sources for those. Code is indexed by area, at directory or module level.
- The index points to documents; it does not copy or summarize their content beyond one line per entry.
- No document other than `INDEX.md`, `SKILL.md`, the pointer in `README.md` and the agent definitions is rewritten,
  moved or renamed.
- Keep this work item to a medium size: at most 6 requirements and 15 test cases. If it cannot be kept medium,
  split the initial `INDEX.md` of the sdlc repository (point 7) into a work item of its own that depends on this one.
