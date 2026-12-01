# Guidelines template and example

Copy the template to `.docs/repository-guidelines.md`, replace every
`<...>` placeholder, delete the comment lines, and commit it on the primary
branch. The form is explained in [guidelines.md](guidelines.md); how the
check uses it is in [stage.md](stage.md). Back to the
[entry document](README.md).

## Template

````markdown
---
version: 1
updated: <YYYY-MM-DD>
owner: <who decides these guidelines>
---

# <Repository name>: guidelines

## Vision

### Now

<One short paragraph: what this repository is and does today, and for whom.>

### Direction

<One short paragraph: what it is becoming over the next releases.>

## Scope

<!-- Work this repository takes. One rule per clause. -->
- SCOPE-1: <a kind of work the repository takes>

## Bounds

<!-- Work this repository does not take, even when asked. Bounds win over scope. -->
- BOUND-1: <a kind of work the repository does not take>

## Constraints

<!-- Conditions every change must meet. -->
- CONSTRAINT-1: <a condition every change must meet>

## Roadmap

### Now

- ROADMAP-1: <what is being worked on now> (<optional link>)

### Next

- ROADMAP-2: <what comes next>

### Later

- ROADMAP-3: <what may come later>

### Not planned

<!-- Work decided against. A request for it is rejected. -->
- ROADMAP-4: <work decided against, and why>

## Change log

- v1 (<YYYY-MM-DD>): First version.
````

## Example

> **This is an example, not a recommendation.** It shows a filled-in file for
> an imaginary command-line tool, `notes-cli`. It is not this repository's
> guidelines and decides nothing for any repository.

````markdown
---
version: 4
updated: 2026-12-01
owner: Jane Example
---

# notes-cli: guidelines

## Vision

### Now

notes-cli keeps plain-text notes in a Git repository and finds them again
from the command line, for one person on one machine.

### Direction

Sharing a notes repository between a few people, still with plain files and
Git as the only storage.

## Scope

- SCOPE-1: Commands that create, find, show and edit notes.
- SCOPE-2: Defects in existing commands, their output and their help.
- SCOPE-3: Import from and export to plain-text formats.

## Bounds

- BOUND-1: Storage other than plain files in a Git repository (databases,
  cloud storage).
- BOUND-2: Hosted services, web servers and graphical user interfaces.

## Constraints

- CONSTRAINT-1: No new runtime dependency without a stated reason in the plan.
- CONSTRAINT-2: Tests never use the network or the user's home directory.

## Roadmap

### Now

- ROADMAP-1: Full-text search across all notes.

### Next

- ROADMAP-2: Shared repositories with merge-friendly note files
  (.docs/roadmaps/2026-12-01/01_sharing/).

### Later

- ROADMAP-3: Note templates.

### Not planned

- ROADMAP-4: Encryption of notes; Git-level tools already cover it.

## Change log

- v4 (2026-12-01): ROADMAP-1 moved from Next to Now; added ROADMAP-4.
- v3 (2026-10-02): Added BOUND-2 after three requests for a web viewer.
- v2 (2026-08-15): Added CONSTRAINT-2.
- v1 (2026-06-01): First version.
````

How the example would decide three requests:

| Request | Decision | Why |
| --- | --- | --- |
| "Add a `notes search` command" | accepted | SCOPE-1, and it matches ROADMAP-1. |
| "Add a web page that shows my notes" | rejected | BOUND-2 (hosted services and graphical user interfaces). The reason suggests an export to a plain-text format (SCOPE-3) instead. |
| "Send a weekly e-mail digest of new notes" | undecided | No scope clause covers it and no bound excludes it; the owner decides, and may add a clause. |
