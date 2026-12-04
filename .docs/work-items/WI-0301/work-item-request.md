---
title: "[cli] sdlc use accepts a repository path, and the shim refuses to override a repository's binding without --force-binding-override"
priority: high
authoredBy: claude-code
fromRepository: llm
---


# Observed need

One machine-wide `sdlc` (the shim at `<home>/bin/sdlc`) runs the bundle a repository's committed `.sdlc/binding.json`
pins. Two gaps remain in how a user steers it.

1. `sdlc use <id>` takes only a full bundle id (`<semVer>-<hash12>`). A user who stands in a repository, or knows a
   directory inside one, cannot say "use what that repository uses"; they must read the binding and copy the id.
2. When `SDLC_BUNDLE` names a bundle that differs from the binding of the repository the user is in, the shim runs
   `SDLC_BUNDLE`'s bundle silently and never reads the binding (`scripts/sdlc-shim.mjs`, `resolveBundle`; pinned by
   `tests/sdlc-shim.test.ts`, case `WI-0282-10000000_TC-PRECEDENCE`). A bundle other than the pinned one can write
   work-item records, schemas and task records that the pinned version's validation then rejects, so a stray exported
   variable can corrupt a repository's invariants without any message.

# Required behavior

1. `sdlc use <target>` accepts a target that is either a bundle id, as today, or a path to a directory. For a path it
   uses the nearest `.sdlc/binding.json` at or above that directory and takes the bundle id that binding pins. `.` is the
   working directory. A target that is a valid bundle id is an id even when a directory of that name exists.
2. For either form `use` writes `<home>/current.json` exactly as it does today (the same file, the same schema, an atomic
   write) and writes no other file. It prints one line that names the bundle id and its version and, for a path, the
   repository root and the binding it read.
3. `use` ends with exit status 1, one line on standard error, and `current.json` keeping its bytes (or staying absent)
   when: the target is neither a valid bundle id nor an existing directory; the directory is not at or below a
   `.sdlc/binding.json`; the binding is malformed; the bundle the binding pins is not installed or fails the existing
   bundle verification; no target or more than one target is given.
4. When `SDLC_BUNDLE` is set and not empty, and a binding applies to the run (the nearest binding of the working
   directory, or the binding of the repository named by `--repository`), and the bundle id of `SDLC_BUNDLE` differs
   from the binding's `sdlc.id`, the shim refuses: exit status 1, one line on standard error that names both ids and the
   flag `--force-binding-override`, and no bundle runs.
5. The shim accepts `--force-binding-override` among its leading arguments, in either order with `--repository <name>`,
   before the command. With it, the conflict of requirement 4 runs the bundle of `SDLC_BUNDLE` and prints one warning line
   on standard error that names both ids. The shim does not forward the flag to the bundle. With no conflicting
   `SDLC_BUNDLE` the flag has no effect and prints nothing.
6. Everything else about bundle selection is unchanged: `SDLC_BUNDLE` equal to the binding's id, `SDLC_BUNDLE` where no
   binding applies, a bound repository with no `SDLC_BUNDLE`, `current.json` and `SDLC_STRICT`, verification, argument,
   stream, signal and exit-status forwarding, and `sdlc version`.
7. SKILL.md and README.md document the target forms of `use`, the refusal and the flag.

# Scope limits

- No new command, no new schema, no change to `current.json`'s schema, the binding schema or the bundle format.
- No prefix target (`0.16`), no `latest` target, no `use` without a target, no `--json` for `use`, no environment
  variable that forces the override, and no change to `bind`.
- A refusal at the shim never reads or changes the repository.

# Amends

The refusal of requirement 4 changes the behavior that WI-0282 pins (`SDLC_BUNDLE` wins silently over a binding). The
plan declares the amendment against the requirement of WI-0282 in force and re-pins `TC-PRECEDENCE` of
`tests/sdlc-shim.test.ts` to the new behavior.

# Proposed test cases

Ids are `<work item>-10000000_TC-<NAME>`. The plan may merge or drop cases it can prove otherwise; it may not drop a
negative case for a failure above. Fixtures are temporary homes and repositories with hand-made fixture bundles, as in
`tests/support/sdlc-shim.ts` (`installBundle`, `bindDirectory`, `runShim`) and `tests/support/installer.ts`; nothing reads
the real HOME or this repository's `.docs` data.

| Name | Type / mode | Purpose | Steps | Expected outcome and pass criteria |
|------|-------------|---------|-------|------------------------------------|
| USE-PATH | integration / executable | Positive case: covers 1 and 2. Fails a `use` that handles only ids, reads only the working directory's binding, or resolves to the outermost binding. | Install bundles B and P. Bind repository R to B, with a subdirectory that has its own binding naming P; bind repository S to P. Run `use .` in R, `use <subdirectory of R without a binding>`, `use <S root>`, `use <subdirectory with its own binding>`, and `use <id of B>`. | After each run `current.json` names B, B, P, P and B in that order; each run exits 0 with exactly one stdout line holding the id and version; for a path the line holds the root. |
| USE-WRITES-ONLY-CURRENT | integration / executable | Positive case: covers 2. Fails a `use` that writes the repository, the registry or a second file. | Take a recursive listing with bytes and modes of the home and of every repository, run `use <path>` and `use <id>`, take the listing again. | The only differences are the bytes of `current.json`; no temporary file remains. |
| USE-REFUSALS | integration / executable | Negative case: covers 3. Fails a `use` that writes a bundle it cannot verify, accepts a non-directory, or changes `current.json` on failure. | With `current.json` naming C, then with none, run `use` with: a nonexistent path; a file path; a directory in no binding; a directory whose binding is malformed JSON; a directory whose binding pins an id that is not installed; a directory whose pinned bundle has a tampered file; `not-an-id`; no argument; two arguments. | Every run exits 1 with exactly one stderr line and an empty stdout; `current.json` has its previous bytes (or is still absent). |
| USE-ID-WINS | integration / executable | Boundary case: covers 1. Fails a `use` that prefers a directory over a valid id. | In the working directory create a directory named like an installed bundle id and run `use <that id>`. | `current.json` names that bundle id, not a binding found in the directory. |
| OVERRIDE-REFUSED | integration / executable | Negative case: covers 4. Fails a shim that lets `SDLC_BUNDLE` win over a binding, checks only the nearest binding and not `--repository`, or runs the bundle before refusing. | Bind R to B. With SDLC_BUNDLE=E (E differs from B), run from R, from a subdirectory of R, and from outside R with `--repository <R>`; the stub bundles write a marker file when they run. | Every run exits 1 with exactly one stderr line that contains both ids and `--force-binding-override`; no marker exists; R and the home are unchanged. |
| OVERRIDE-FORCED | integration / executable | Positive case: covers 5. Fails a shim that ignores the flag, forwards it to the bundle, accepts it only in one position, or warns twice or not at all. | In R (bound to B) with SDLC_BUNDLE=E run `--force-binding-override work-item list`, `--repository R --force-binding-override work-item list` and `--force-binding-override --repository R work-item list`. | Each run exits 0, the stub prints E, exactly one stderr line holds both ids, and the stub's arguments do not contain `--force-binding-override`. |
| OVERRIDE-NOT-TRIGGERED | integration / executable | Boundary case: covers 4, 5 and 6. Fails a shim that refuses when nothing conflicts or that changes the existing selection. | (a) SDLC_BUNDLE equal to R's binding id; (b) SDLC_BUNDLE with a working directory in no binding; (c) the flag with no SDLC_BUNDLE in R; (d) neither, in R. | (a) to (d) exit 0 with no stderr line; the stub prints the bundle of SDLC_BUNDLE for (a) and (b) and B for (c) and (d); the stub of (c) does not receive the flag. |
| DOCS | inspection | Positive case: covers 7. | Read the sections of SKILL.md and README.md that describe `use` and the shim. | Each states both target forms, the refusal and `--force-binding-override`. |
| GATES | operational | Covers 6 and the unchanged behavior: the full test suite, typecheck, build and `work-item validate` pass. | Run the repository gates. | All exit 0; the re-pinned `TC-PRECEDENCE` and the other cases of `tests/sdlc-shim.test.ts` pass. |

# Owner decisions the plan records, it does not make

- Flag name. `--force-binding-override` is the owner's choice; the existing precedent is `--allow-downgrade`.
- `use` inside a bound repository writes the machine default and does not refuse, because a binding already outranks
  `current.json`; only an explicit selection that contradicts a binding is refused.
- The flag is a command-line flag only; a CI environment variable is not added.
