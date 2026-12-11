# Repository guidelines: recording, sharing, maintaining and reading them

The acceptance stage checks every request against guidelines that you, the
repository owner, write: the repository's **vision**, **scope**, **bounds**,
**constraints** and **roadmap**. This document says where and in what form
they are recorded, how you communicate, maintain and evolve them, and how you
(or anyone) find the current and the planned future vision and roadmap. The
stage that uses them is in [stage.md](stage.md); a template and an example are
in [guidelines-template.md](guidelines-template.md). Back to the
[entry document](README.md).

## The five kinds of guideline

| Kind | Question it answers | Used by the check as |
| --- | --- | --- |
| Vision | Why does the repository exist, and what is it becoming? | Context for reading the clauses; never the sole basis of a decision. |
| Scope | What kinds of work does the repository take? | A request inside a scope clause is acceptable. |
| Bounds | What kinds of work does it not take, even when asked? | A request inside a bound is rejected. |
| Constraints | What must every change respect? | A request that can only be done by breaking one is rejected; otherwise the planner carries the constraint into the plan. |
| Roadmap | What is being worked on now, what comes next, later, and what is not planned? | *Not planned* entries reject; *Now*, *Next* and *Later* entries are cited when a request matches them. |

Scope and bounds are deliberately separate lists. Scope says yes, bounds say
no, and bounds win when both apply. A request that neither covers is
undecided and comes to you: that is how the guidelines tell you where they
have a gap.

## Where they are recorded

**One file per repository: `.docs/repository-guidelines.md`**, committed on the
primary branch (`master` or `main`).

- One file, so that everything a request is checked against is in one place
  and has one version number.
- Under `.docs/`, beside `.docs/work-items/`, which every sdlc repository has.
- In the repository itself, so that the guidelines are versioned, reviewed and
  shipped with the code they govern, and any clone can read them offline.
- The committed file on the primary branch is the one in force. Edits in a
  working tree or on another branch have no effect until they reach the
  primary branch. sdlc reads it from the primary branch's committed tree, as
  it reads dependencies of other repositories.

Longer roadmap material, such as phase-by-phase roadmaps with prepared request
files, may live elsewhere (WI-0182 proposes `.docs/roadmaps/<date>/`); the
guidelines' roadmap entries link to it instead of copying it.

## The form of the file

A Markdown file with a front-matter header and fixed sections, so that people
read it as a document and `sdlc` reads it as data. The full template is in
[guidelines-template.md](guidelines-template.md).

### Front matter

```yaml
---
version: 4
updated: 2026-12-01
owner: Jane Example
---
```

| Key | Value |
| --- | --- |
| `version` | A positive integer, raised by exactly one in every commit that changes what a request is checked against (any clause, the vision, the roadmap). Decisions record it, so a decision can always be read against the guidelines it was made under. |
| `updated` | The date (`YYYY-MM-DD`) of the last change. |
| `owner` | Who decides the guidelines and answers undecided requests. A name, a team, or a handle. |

No other key is allowed, so a typo is caught by validation instead of being
silently ignored.

### Sections

Level-two headings, all present, in this order:

| Section | Contents |
| --- | --- |
| `## Vision` | Two level-three subsections: `### Now`, a short paragraph on what the repository is today, and `### Direction`, a short paragraph on what it is becoming. |
| `## Scope` | A list of clauses `- SCOPE-<n>: <text>`. |
| `## Bounds` | A list of clauses `- BOUND-<n>: <text>`. |
| `## Constraints` | A list of clauses `- CONSTRAINT-<n>: <text>`. |
| `## Roadmap` | Four level-three subsections, `### Now`, `### Next`, `### Later` and `### Not planned`, each a list of clauses `- ROADMAP-<n>: <text>`, optionally ending with a link (to a roadmap phase, a work item, or a document). |
| `## Change log` | A list, newest first, one entry per version: `- v<version> (<date>): <what changed and why>`. |

A section may be empty (for example no bounds yet); its heading stays, so that
an empty section is a visible choice, not an omission. A level-one title line
before `## Vision` and HTML comments anywhere are allowed and are ignored by
the check.

### Clauses

- A clause is one list item whose text starts with its identifier and a colon:
  `SCOPE-3: ...`. The text may continue on indented lines.
- Identifiers are unique across the file, numbered per kind, and **never
  reused**: a removed clause's identifier is retired, so a decision that cites
  it keeps its meaning.
- A roadmap clause keeps its identifier when it moves between *Now*, *Next*,
  *Later* and *Not planned*. Moving it is how the roadmap evolves.
- One clause states one rule. A clause the check can apply says what kind of
  work it covers in words a request would use, for example "commands that read
  work items" rather than "good tooling".

`sdlc guidelines validate` checks the header, the section order, the clause
form and the uniqueness of identifiers, and the pre-commit hook runs it on a
staged `.docs/repository-guidelines.md`, so the file on the primary branch is
always readable by the stage.

## How you communicate them

- **The file is the message.** Link it from the repository's README so that
  people find it before they ask.
- **`sdlc guidelines show`** prints the guidelines in force on the primary
  branch, so nobody needs to know the path. Any agent or person reads another
  registered repository's guidelines with
  `sdlc --repository <name> guidelines show`.
- **Agents read them before they ask.** An agent that writes a request draft
  for a repository reads its guidelines first and names, in the draft, the
  scope clause the request falls under, or says that none does.
- **Every decision cites clauses.** A rejected request tells its requester
  which clause it broke and, where it can, what would be inside; an accepted
  request records which clause it fell under.

## How you maintain them

- **Edit the file on the primary branch**, in one commit per change, with the
  subject `guidelines: <what changed>`. In the same commit, raise `version` by
  one, set `updated`, and add a `Change log` entry that says what changed and
  why.
- **Or change it through a work item**, when you want the change planned and
  reviewed like any other: file a request for the change; its only owned path
  is `.docs/repository-guidelines.md`.
- **Keep it short.** The check works best with few, sharp clauses. When the
  acceptor sends you undecided requests on the same topic, add a scope or a
  bound clause for it.
- **Review it at moments that already exist**, for example when a roadmap
  entry is finished, at a release, or when `sdlc work-item list --status
  rejected` shows a pattern you did not intend.

## How you evolve them

| Change | What happens to requests |
| --- | --- |
| A roadmap entry is done | Remove it (its identifier is retired) and note it in the change log. Nothing else changes. |
| A roadmap entry moves (for example *Next* to *Now*, or *Later* to *Not planned*) | Keep its identifier. Requests decided before keep their decisions. |
| A bound or a *Not planned* entry is removed, or a scope clause is added | Some rejected requests may now be inside. `sdlc work-item list --status rejected --stale-decisions` lists those decided under an older version; `sdlc work-item reconsider` sends each one you choose back to the check. |
| A bound or a *Not planned* entry is added, or a scope clause is removed | Requests already accepted or planned are not affected: a guideline change never cancels decided or planned work. Withdraw or abandon such work explicitly if you no longer want it (the commands of WI-0143 and WI-0135). |
| The vision changes | Update both `### Now` and `### Direction`, and the clauses that follow from it, in one version. |

Because each decision records its `guidelinesVersion` and each version has a
change-log entry and a commit, you can always tell which guidelines a decision
was made under and what has changed since.

## How you determine the current and the future vision and roadmap

| You want | Command | Or read in the file |
| --- | --- | --- |
| The vision and roadmap in force today | `sdlc guidelines show` | `## Vision` / `### Now`, and `## Roadmap` / `### Now` |
| Where the repository is going | `sdlc guidelines show --future` | `## Vision` / `### Direction`, and `## Roadmap` / `### Next`, `### Later` and `### Not planned` |
| Both, with scope, bounds and constraints | `sdlc guidelines show --all` | The whole file |
| How the guidelines got here | `sdlc guidelines show --history` | `## Change log`, and `git log <primary> -- .docs/repository-guidelines.md` |
| The work already accepted and waiting to be planned | `sdlc work-item list --status accepted` | |
| What has been turned away, and why | `sdlc work-item list --status rejected` | |
| Rejections that the current guidelines might no longer support | `sdlc work-item list --status rejected --stale-decisions` | |

Every `guidelines show` form takes `--json` for agents and scripts, and
`--repository <name>` (before the command) to read another registered
repository.

## What these documents do not decide

They decide no repository's vision, scope, bounds, constraints or roadmap,
including this repository's. The owner writes them. The example in
[guidelines-template.md](guidelines-template.md) is an example.
