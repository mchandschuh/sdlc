---
title: "Add sdlc install: set up a repository with one command, from a version tag, --latest or --latest-tag"
priority: urgent
authoredBy: Claude Code session (owner request)
fromRepository: sdlc
dependsOn:
  - WI-0331
  - WI-0353
---

## Observed need

With `sdlc` on the PATH, a user expects to enter a repository and run `sdlc install`. No such command exists.

- Setting up a repository needs `node <sdlc>/scripts/install.mjs --bind` from an sdlc checkout.
- `sdlc bind <id>` needs a bundle id (`<semVer>-<hash12>`) the user has to look up, and does not install the Git hooks.
- `sdlc bundle install` adds a bundle to the sdlc home and sets up no repository.
- `sdlc uninstall` exists, so `install` is the name a user looks for.

`.docs/transition-scripts-to-sdlc-commands/recommendations.md` says `scripts/install.mjs` cannot be an sdlc command,
because it must run before any sdlc exists. That holds for the first install on a machine, and the script stays for it.
This request covers every later repository, where `sdlc` already runs.

## Required behavior

`sdlc install [<version> | --latest | --latest-tag | --bundle <id>] [--sdlc <path>] [--repository <path>]
[--primary-branch <name>] [--skill <dir>] [--no-bind] [--allow-downgrade] [--offline] [--yes | --ci] [--dry-run] [--json]`

### Choosing the version

At most one selector is accepted; two exit 2.

- `<version>`: a release tag such as `0.19.0`. A leading `v` is accepted.
- `--latest-tag`: the release tag with the highest semantic version. Pre-release tags are ignored.
- `--latest`: the tip commit of the primary branch of the sdlc source, released or not.
- `--bundle <id>`: an installed bundle, with no lookup.
- No selector: the bundle the repository is already bound to, so that a rerun or a fresh clone never changes the version;
  in an unbound repository, the bundle `<home>/current.json` names.

### Where it looks

1. GitHub: the sdlc source URL recorded in the source record of the running bundle, with the user's own Git credentials.
2. The local sdlc checkout, when GitHub cannot be reached or does not have the requested tag, or no release tag at all
   for `--latest-tag`: `--sdlc <path>` when given, otherwise the configured `sdlcSourceRepository`.

- `--sdlc <path>` or `--offline` skips GitHub.
- The command prints which source it used, the tag or branch, the commit and the bundle id. A fallback names its reason.
- When GitHub answers `--latest` or `--latest-tag` and the local checkout holds a newer release tag, it says so in one
  line and still uses GitHub's answer.
- The same tag naming different commits on GitHub and in the local checkout is reported, never resolved silently.
- When neither source has the version, it fails with one line that names both places tried, and changes nothing.
- An already installed bundle built from the resolved commit is reused without a build.
- A fetch follows the trust decision (`trusted-sources.json`, `--yes`, `--ci`), the bounded network behavior and the
  temporary-directory cleanup of the bootstrap script. The local checkout is only read: its branch, index and working
  tree stay as they are, and uncommitted changes are not part of the bundle.

### Setting up the repository

- Install the bundle, the shim, the registry entry, the Git hooks and the `info/exclude` line, then bind the repository
  (one commit, with the refusals of `sdlc bind`). `--no-bind` leaves out the bind and its commit.
- `--primary-branch` behaves as WI-0353 defines it for `bind`. `--skill <dir>` uses the managed skill install of WI-0331.
- Every refusal is checked before the first write. A rerun with the same result makes no commit and exits 0.
- `--dry-run` resolves the version, prints each step and writes nothing.
- It ends by naming the next command, `sdlc launch`.
- The unbound-repository line of `sdlc launch` names `sdlc install` as its fix.
- `sdlc --help` lists `install` under Setup, and the README quick start uses it once sdlc is on the PATH.

Reuse the code behind `install.mjs`, `--from-bundle`, `sdlc bind` and the bootstrap script; do not add a second
implementation of any step.

## Scope limits

- No change to how the first install on a machine works, and no npm or other package registry.
- No GitHub API or GitHub Releases: tags and commits through Git only.
- It never pushes, creates a tag or changes the version other repositories are bound to.
- `sdlcSourceRepository` is read, never written: setting it also turns on the development-only roles.

## Tests

Temporary homes and repositories, with a local bare repository in place of GitHub. Cover each selector; GitHub
unreachable, without the tag, and behind the local checkout; one tag with two commits; no source at all; `--offline`;
an untrusted source with `--ci`; a rerun; a downgrade; `--no-bind`; `--dry-run`; and a failure at each step.
