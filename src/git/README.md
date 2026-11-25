# Git library

This directory contains a standalone TypeScript library for building safe,
parameterized operations on top of [`simple-git`](https://github.com/steveukx/git-js).

It is intentionally **not SDLC-specific**. The library does not know about
work items, task identifiers, `.docs/`, schemas, CLI commands, or any other
application domain. Callers provide refs, paths, prefixes, patterns, and commit
messages explicitly.

## Public API

Import the library from `src/git/index.ts`:

```ts
import { Git } from './git/index.js';

const git = Git.fromRepository('/path/to/repository');
```

Create a repository through the same parameterized Git boundary:

```ts
const git = await Git.createRepository({
  path: '/path/to/repository',
  initialBranch: 'master',
});
```

`createRepository` delegates to `simple-git`'s `init` method. The `path`,
`bare`, and `initialBranch` options are generic Git concerns; the library does
not assume a work-item layout or a branch name.

### Directory listing

`listDirectories` reads directory entries from any Git ref. Filtering is
lexical and generic:

```ts
const entries = await git.listDirectories({
  ref: 'refs/heads/master',
  directory: 'docs/',
  pattern: /^[a-z0-9-]+$/u,
  min: 'alpha',
  max: 'omega',
  order: 'asc',
});
```

`min` and `max` are inclusive string bounds. The method compares entry names
lexically; it does not interpret numeric identifiers or assume any naming
convention. Filtering occurs before ordering and pagination.

### Isolated-index branch commits

`commitToBranch` creates and atomically publishes a commit with a temporary
`GIT_INDEX_FILE`, captures the branch parent, stages only the supplied paths,
and uses compare-and-swap ref updates. It can update the branch checked out in
the current worktree and refreshes only the supplied paths in that worktree's
index; it rejects a target branch checked out in another worktree.

### Scoped additions-only commits

`commitScopedAdditions` validates a proposed tree before publishing it. It
rejects an existing target path, empty diffs, malformed name-status output,
non-additive changes, and changes outside the caller-provided path prefix.

## Domain boundary

Application-specific behavior belongs in a caller or adapter. For example, a
caller may interpret names returned by `listDirectories` as work-item IDs, but
the Git library must remain unaware of that interpretation.

## Testing

The unit tests inject fake `SimpleGit` clients and verify command arguments and
safety checks without requiring a live repository mutation.