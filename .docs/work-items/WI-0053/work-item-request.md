# BUG: install.mjs hooks resolve sdlc scripts from the target repository instead of the script directory

#Details

BUG: scripts/install.mjs is intended to be run from other repositories to install the sdlc-managed Git hooks there,
but it assumes the sdlc scripts live in the repository being installed into. `managedBlock` writes
`node "<target-repo-root>/scripts/git_hooks.mjs" dispatch ...` into every hook, where the root is derived from the
current working directory (`git rev-parse --show-toplevel`). When run from another repository, every installed hook
references a dispatcher that does not exist there and fails. `scripts/git_hooks.mjs` repeats the assumption by spawning
`<target-repo-root>/bin/cli.js` for pre-commit work-item validation. Remove the assumption: resolve sdlc-owned files
(git_hooks.mjs, bin/cli.js) from the running script's own directory using a Node.js mechanism (import.meta.dirname)
rather than cwd or the ~/.sdlc/config.json repositoryDirectory value, while repository data stays relative to the
target repository.
