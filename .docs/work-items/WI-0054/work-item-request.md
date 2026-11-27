# BUG: work-item new atomic commit strips the process environment, losing the Git identity

#Details

BUG: `sdlc work-item new --title Limit` fails in a fresh terminal with "Author identity unknown ... fatal: empty ident
name ... not allowed" when the Git identity is defined only in ~/.gitconfig. `createWorkItemNew` commits the request to
master through `Git.commitToBranch`, which builds an isolated simple-git client with
`.env('GIT_INDEX_FILE', indexPath)`. In simple-git 4.1.0 the single-key `.env(name, value)` form replaces the child
environment with only that key, so `read-tree`, `add`, `write-tree`, and `commit-tree` run without HOME,
XDG_CONFIG_HOME, PATH, GIT_AUTHOR_*/GIT_COMMITTER_*, or GIT_CONFIG_GLOBAL. Git therefore cannot read global config and
`commit-tree` cannot resolve user.name/user.email. The regression came from bd3b7a4, which replaced the
`{ ...process.env, GIT_INDEX_FILE }` environment with the single-key form. Every test fixture sets a repository-local
identity, which hides the defect. Fix: the isolated Git child must inherit the process environment and override only
GIT_INDEX_FILE. A commit failure must produce a single actionable sdlc error and leave no request file or master ref
change. A successful run from a branch other than master must not leave the generated request file untracked in the
current worktree. Comparing the checked-out worktree with the repository root must be realpath-equivalent.
