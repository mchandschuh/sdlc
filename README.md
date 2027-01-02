# sdlc

Schema-first SDLC process definitions and, eventually, a CLI built on top of
[`langgraph-exec`](https://github.com/mchandschuh/langgraph-exec).

To find where something is documented, or which code area is responsible for it, start at the repository
index, [`INDEX.md`](INDEX.md).

Which section do I need?

- I work in a repository that is already bound to sdlc (a teammate): [Quick start](#quick-start).
- I want to bind a new repository to sdlc: [Installation](#installation) and `sdlc bind`.
- I develop sdlc itself: `scripts/install.mjs` ([Developing sdlc itself](#developing-sdlc-itself)).

## Quick start

You need Linux (or WSL) with bash or zsh, a Node.js that satisfies the binding's `sdlc.node` (`scripts/init.mjs` exits 16 otherwise), git and claude. Check them:

```bash
node -v && git --version && claude --version
```

In a bound repository, run these seven commands (`. scripts/init.sh` works only in a bound repository, at its root):

```bash
git clone <repository-url> app && cd app
. scripts/init.sh
node scripts/init.mjs --persist --yes
sdlc skill install --tool claude
sdlc doctor
sdlc launch --dry-run
sdlc launch
```

`sdlc doctor` prints one line for each check (a problem line ends with `fix: <command>`), for example:

```text
binding: ok (<repository>/.sdlc/binding.json names sdlc 1.0.0 (bundle 1.0.0-0123456789ab))
PATH: ok (the first sdlc on PATH is <home>/bin/sdlc)
launch: ok (<HOME>/.claude/agents is not a link into an sdlc source checkout, so a launch uses ...)
```

`sdlc launch --dry-run` runs every check, prints what a launch would do and starts nothing:

```text
repository: <repository>
configuration: {...}
command: claude --add-dir <home>/<id> --agent sdlc-claude-entry ...
```

Problems: [`sdlc` is not found](#which-sdlc-not-found), [no binding](#no-binding), [init.sh must be sourced](#init-sh-must-be-sourced), [a skill link is stale](#skill-stale), [a copy](#skill-copy) or [missing](#skill-missing), [an unpaired marker](#unpaired-marker).

## Task index

- Install: [Quick start](#quick-start), [Installation](#installation), [Setup for a teammate](#setup-for-a-teammate-sdlc-bootstrap) and [The repository init script](#the-repository-init-script-scriptsinitmjs).
- Bind: [Installation](#installation) and the `sdlc bind` command in [Commands](#commands).
- Versions: [Which version runs?](#which-version-runs).
- Launch: [Launch from an installed bundle](#launch-from-an-installed-bundle) and `sdlc launch`.
- Migrate: [Migrating from the legacy layout](#migrating-from-the-legacy-layout).
- Recovery: [Recovery messages](#recovery-messages).
- Releases: how sdlc is released today and what is planned, in [`.docs/release-methodology.md`](.docs/release-methodology.md).

## Which version runs?

The repository's `.sdlc/binding.json` decides which sdlc code `sdlc` runs in it, and `sdlc version` prints the answer.

| Where you are | What runs |
| --- | --- |
| A repository bound to an installed bundle | that bundle, whatever `sdlc use` selected |
| A repository bound to a checkout with `sdlc bind --checkout [<directory>]` | the live checkout: its current files and build, uncommitted changes included |
| Anywhere without a binding | the bundle `sdlc use <id>` selected, with one warning line that names `current.json` |

- `sdlc use` changes only what runs where no binding applies; it does not affect bound repositories.
- In a bound repository, `SDLC_BUNDLE` naming anything but the bound bundle is refused without `--force-binding-override`.
- A checkout runs only after `sdlc bind --checkout` approved it for the repository on this machine, and only when it has a
  build (`yarn build`). Otherwise one line says why and how to fix it, and nothing else runs.
- The sdlc repository is bound to its own checkout: `sdlc` runs the code of its main checkout everywhere in it, linked
  worktrees included.
- `sdlc` runs what the binding names, and `node ./bin/cli.js`, the tests and the gates of a worktree run that worktree's own
  code; run `yarn build` in that worktree before `node ./bin/cli.js`.
- A worktree reads the binding of its own branch: a branch cut before the bind commit keeps the earlier choice until it
  takes the primary branch.

## The installed model

sdlc is installed once per machine and bound once per repository; nothing in an installed bundle refers to the checkout that
built it. A repository can instead be bound to a live checkout ("Which version runs?").
The sdlc home is `$SDLC_HOME` when that is set and not empty, otherwise `~/.sdlc`:

```text
<home>/
  <semVer>-<hash12>/    an installed bundle (read-only): bin, dist, scripts, schemas, agents, node_modules, bundle.json
  sources/<id>.json     where the bundle was built from (sdlc-bundle-source/v1)
  bin/sdlc, sdlc.mjs    the shim, a version-independent launcher that holds no sdlc logic
  bin/init.mjs          prints the shell code that puts the shim first on one terminal's PATH
  current.json          the bundle `sdlc` runs when nothing else chooses one (sdlc-current/v1)
  migrations/           the records of `sdlc migrate` (sdlc-migration-record/v1)
```

The repository registry (`sdlc-registry/v1`) is the one file that stays at `~/.sdlc/registry.json` whatever `SDLC_HOME` says.

Several bundles coexist. A repository chooses its bundle with the one file it commits, `.sdlc/binding.json`
(`sdlc-binding/v1`): the bundle id and hash it uses, where the bundle comes from, and a random `repositoryId` that is the
repository's identity in the registry, whatever its directory is called. The shim reads the nearest binding, verifies the
bundle against its manifest and runs it, so teammates bound to different versions each run their own bundle, their own Git
hooks and their own agents. The other form of the binding, `{"kind": "checkout"}` in place of the bundle, names a local
sdlc checkout ("Version-independent shim"). A bound repository tracks the binding, its init script (`scripts/init.mjs`, committed by every
bind), an optional `.sdlc/config.json` of team policy and an optional setup script (`scripts/install.mjs`, written by
`sdlc bootstrap`), and no other installation file.

The flow, with the sections that describe each step:

1. A developer runs `node scripts/install.mjs --bind` from a checkout: bundle, shim and `init.mjs` are installed and one
   commit binds the repository and adds the repository's init script `scripts/init.mjs` ("Installation").
2. In a terminal of a fresh clone, `eval "$(node scripts/init.mjs)"` installs the pinned bundle when the machine lacks it,
   sets the clone up and puts `sdlc` on that terminal's PATH ("The repository init script: `scripts/init.mjs`"). The
   optional setup script of `sdlc bootstrap` installs and sets up without the PATH step ("Setup for a teammate: `sdlc
   bootstrap`").
3. In a terminal of a machine that has the bundle, `eval "$(node "${SDLC_HOME:-$HOME/.sdlc}/bin/init.mjs")"` puts the shim
   on that terminal's PATH ("One terminal, one repository").
4. A machine that still has the legacy layout (a `~/.claude/agents` link or an `sdlc` on PATH linked into a checkout) is
   migrated with `sdlc migrate` ("Migrating from the legacy layout"); the messages every part prints when something is
   missing are listed in "Recovery messages".

## CLI plumbing

The package uses native ESM, TypeScript, and Yarn through Corepack:

```bash
yarn install
yarn build
node ./bin/cli.js --help
node ./bin/cli.js --version
yarn test

# After local registration:
sdlc --help
sdlc --version
sdlc work-item list --work-item WI-0001
sdlc task list --work-item WI-0001
```

The short aliases `-h` and `-v` are equivalent to `--help` and `--version`.
The launcher runs compiled JavaScript from `dist/`; local TypeScript execution
is available through `yarn dev`.

`sdlc --help` lists the commands in titled sections: Work (`question`, `task`, `work-item`), Setup (`bind`, `bootstrap`,
`bundle`, `config`, `doctor`, `migrate`, `unbind`, `uninstall`, `use`), Inspect (`guidelines`, `ref`, `repository`, `stat`,
`version`), Internal (`hook`, which the Git hooks call) and Other, which holds every command that none of them names. The
sections come from one table in `src/cli/help.ts`; the help of a command group and of a command is unchanged.

A mistyped command or subcommand gets a suggestion when exactly one known command at that level is within edit distance 2:
typing `bnd` for `bind` prints `Did you mean "bind"?` on standard error, after the lines printed without it, with the same exit
status; the suggested command is never run, and an unknown option gets no suggestion.

`sdlc completion bash` and `sdlc completion zsh` print a completion script on standard output (they write no file) for the
top-level commands, the subcommands of each command group and the documented options of each command, generated from the same
command catalog as `--help`. Load it into the current shell with `eval "$(sdlc completion bash)"` (zsh: `eval "$(sdlc completion zsh)"`
after `compinit`), or add that line to the shell's startup file. A missing shell, or any other shell, is one line on standard error and exit status 1.

## Installation

`scripts/install.mjs` is the developer setup step. A run builds the bundle of the checkout's `HEAD` commit, installs it
into the sdlc home, and sets up the Git repository that contains the current directory:

```bash
node ./scripts/install.mjs                 # install the bundle of HEAD and set up this repository
node ./scripts/install.mjs --bind          # also bind this repository to that bundle: one commit on main or master
node ./scripts/install.mjs --dry-run       # print what a run would do and write nothing
node ./scripts/install.mjs --link-source   # the layout before the bundles: the pin, the entry scripts, the agents link
node ./scripts/install.mjs --hooks         # managed git hooks (with --link-source: the dispatching hooks)
node ./scripts/install.mjs --skill ~/.claude/skills/sdlc  # symlink SKILL.md of the installed bundle
node ./scripts/install.mjs --no-agents     # with --link-source: skip the ~/.claude/agents link
node <home>/<id>/scripts/install.mjs --from-bundle  # set a clone up from an installed bundle: no checkout, no build
```

The sdlc home is `$SDLC_HOME` when that is set and not empty, otherwise `~/.sdlc`. A default run does these steps, each
idempotent, and prints one `sdlc-install-report/v1` document (`schemas/sdlc-install-report`; `--dry-run` adds `steps`):

- **The bundle.** It runs `scripts/build-bundle.mjs --final-home <home>` on the committed `HEAD` (uncommitted changes are
  not part of the bundle), so the bundle's final path is `<home>/<id>`, and installs it with `sdlc bundle install`. It
  writes `<home>/sources/<id>.json` (`sdlc-bundle-source/v1`): the commit, tree, tag and remote the bundle was built
  from, which `sdlc bind` copies into a binding.
- **The shim.** It installs `<home>/bin/sdlc.mjs` (the shim, executable), `<home>/bin/sdlc` (a link to it) and
  `<home>/bin/init.mjs` (below), and writes `<home>/current.json` naming the bundle only when it does not exist, so a
  rerun or a second version never changes which bundle `sdlc` runs outside a bound repository (`sdlc use <id>` does).
  Nothing it writes holds the path of the checkout, so the checkout can be moved or deleted afterwards.
- **The repository.** It registers the repository, installs the Git hooks (four shim hooks; in the sdlc repository itself
  the dispatching hooks), and adds `.claude/.scratch/` to the shared `info/exclude`. It makes no commit and does not touch
  `.gitignore`. In the sdlc repository itself it never writes a binding.
- **The per-user repository file.** A run that writes (not `--dry-run`, not refused) also creates the per-user repository
  file from a legacy `.claude/sdlc-orchestrator.json` when none exists, and names it on standard error ("Developing sdlc
  itself").
- **`--bind`.** It adds `.sdlc/binding.json` and the repository's init script `scripts/init.mjs` (an executable byte copy of
  `scripts/init-template.mjs` of the bundle) and removes the legacy `.sdlc/version.json` and the six scripts of
  `.sdlc/scripts/` in one commit on `main` or `master`, through `sdlc bind`, and no other path. A bind to another bundle
  refreshes the script in the same commit. A repository already bound to the bundle gets no commit when its init script has
  the template's bytes and is executable, and otherwise one commit that adds or updates only the script and leaves
  `.sdlc/binding.json` and its `repositoryId` as they were. It refuses, before writing anything, on any other branch, on a
  detached `HEAD`, with uncommitted changes to the binding, the legacy paths or `scripts/init.mjs`, when `scripts/init.mjs`
  at `HEAD` is not an sdlc init script (it lacks the marker line of the template, so a bind never replaces a script of the
  repository's own), in the sdlc repository itself, and for a version lower than the bound one unless `--allow-downgrade` is
  given. A run from a checkout of another bundle than the one the repository is bound to refuses unless `--bind` is given,
  and changes nothing. In a repository bound to a checkout a run installs, registers and sets up as usual and leaves the
  binding as it is, and `--bind` replaces the checkout binding with the bundle binding and prints one warning line that
  records the checkout wrote may not validate with the bound version. After a bind it prints one warning line on standard error when no remote-tracking branch of the
  checkout's `origin` contains the bound commit, or the checkout has no `origin` ("The repository init script").

`--link-source` restores the layout of the installers before bundles: the legacy pin and entry scripts, the
`.gitignore` commit and the `~/.claude/agents` link into this checkout. The messages of the legacy entry scripts and of a
source launch name `install.mjs --link-source`.

### Setup for a teammate: `sdlc bootstrap`

A repository that is bound to a bundle (`.sdlc/binding.json`) gives a teammate one script to run in a fresh clone.
`sdlc bootstrap [--path <file>]` writes it into the repository that holds the working directory: a byte copy of
`scripts/bootstrap-template.mjs` of the sdlc installation that runs the command, executable, at `scripts/install.mjs` by
default or at the repository-relative `--path`. It is one Node.js file that imports `node:` modules only and holds no sdlc
code and no path into an sdlc installation. The command makes no commit (commit the file with the repository), leaves a file
that already holds the same bytes as it is, and refuses with one line, writing nothing, outside a Git repository, for an
absolute `--path` or one that leaves the repository, and when the path holds a file with other bytes, which is never
replaced (so the default path never overwrites the sdlc repository's own installer).

The script installs the bundle and sets the clone up but cannot change the `PATH` of your terminal: see [Why init.mjs alone does not set PATH](#why-initmjs-alone-does-not-set-path).

```bash
node scripts/install.mjs                       # in a fresh clone: install the pinned sdlc and set the clone up
node scripts/install.mjs --print-id            # print the bundle id the binding pins and nothing else
node scripts/install.mjs --sdlc <path>         # obtain sdlc from a local sdlc checkout that is at the pinned commit
node scripts/install.mjs --offline             # use no network (exit 10 when the bundle is not installed)
node scripts/install.mjs --ci --yes            # never prompt, and trust the network source
node scripts/install.mjs --help                # every option and exit code
```

The script reads `.sdlc/binding.json` and does these things in order:

- **The binding and Node.** A binding that is missing, is not valid JSON, or lacks or malforms a value the script needs
  exits 2 with one line that names the file. A running Node.js that does not satisfy the binding's `sdlc.node` (the range
  `package.json` `engines.node` gives it, for example `>=22`) exits 16. `--print-id` prints the id and exits 0.
- **An installed bundle.** When `<home>/<id>` is an installed bundle whose `bundle.json` `hash` equals the binding's, the
  script fetches, builds and installs nothing and uses no network (it works with the network blocked), and goes on to the
  setup of the clone. `<home>` is `$SDLC_HOME` when that is set and not empty, otherwise `~/.sdlc`.
- **Trust.** Before it fetches from a network source (an archive URL or the source URL of the binding) the URL needs a
  one-time decision: a URL listed in `<home>/trusted-sources.json` (`sdlc-trusted-sources/v1`, a `schema` and a list of
  `urls`) is trusted; otherwise `--yes` trusts it; without `--yes` and without `--ci` the script asks on standard error and
  reads one line from standard input (`y` or `yes` trusts, anything else, or no input, does not); `--ci` never asks. An
  untrusted source exits 15 before anything is fetched or written. A URL trusted by `--yes` or an answer is added to the
  list once the bundle is installed. `--sdlc <path>` needs no decision. `--offline` forbids every network access: with no
  installed bundle it exits 10 unless `--sdlc` is given.
- **The sources, in this order.** (1) `--sdlc <path>`, a local sdlc checkout that must be at the pinned commit, built by
  its `scripts/build-bundle.mjs` into a temporary directory with the final path `<home>/<id>` (the checkout is never
  written); (2) otherwise the first archive of the binding's `sdlc.archives`, a download whose sha256 must equal the pinned
  one before anything is extracted, a gzip tar that holds one copy of a bundle (`bundle.json` at its top level; this script consumes
  such an archive and does not define a format for packing one); (3) otherwise a `git clone` of `sdlc.source.url` with your own git and ssh
  credentials, checked out at the exact pinned `sdlc.source.commit` and built like (1). There is no fallback from one
  source to the next.
- **Verify, then install.** The script compares the content hash of the built or extracted bundle with the binding's and
  runs `bundle install` of that bundle only when they are equal, so a wrong commit or a tampered archive installs nothing.
- **The setup of the clone.** It runs `scripts/install.mjs --from-bundle` of `<home>/<id>` in the clone (below): the shim
  in `<home>/bin`, the registry entry, the four Git hooks and the `.claude/.scratch/` line in `info/exclude`. It makes no
  commit. The temporary directory is removed on success, on failure and on SIGINT, SIGTERM and SIGHUP.

Every failure is one line on standard error and one of these exit codes: `2` invalid binding, `10` bundle not installed
while `--offline`, `11` authentication failure (git, or HTTP 401 and 403), `12` the checkout or clone is not at the pinned
commit, `13` archive sha256, bundle hash or integrity mismatch, `14` build failure, `15` untrusted source, `16`
unsupported Node.js, and `1` for any other failure. A private sdlc repository uses your own git and ssh credentials; `--ci`
sets `GIT_TERMINAL_PROMPT=0` for git.

`install.mjs --from-bundle`, run as `<home>/<id>/scripts/install.mjs` of an installed bundle, is the setup the script runs
after the install, with no sdlc checkout and no build: it installs the bundle's shim as the executable `<home>/bin/sdlc.mjs`
with `<home>/bin/sdlc` and `<home>/bin/init.mjs`, writes `<home>/current.json` naming the bundle only when none exists,
registers the repository, installs the Git hooks and adds the `info/exclude` line, as the default run does after its
bundle install. It installs no bundle, builds nothing, commits nothing, prints one line and no install report, and
refuses, with one line on standard error and nothing changed, `--bind`, `--link-source`, `--dry-run` and `--skill`, and a
run whose own directory is not an installed `<home>/<id>`. The registry stays at `~/.sdlc/registry.json` whatever
`SDLC_HOME` says. The hooks need the shim `<home>/bin/sdlc.mjs` that this step installs.

### The repository init script: `scripts/init.mjs`

Every bind commits the repository's own init script, `scripts/init.mjs`: an executable byte copy of
`scripts/init-template.mjs` of the sdlc installation that runs the bind (`install.mjs --bind` runs the bind of the bundle it
binds), in the one binding commit beside `.sdlc/binding.json`. The template carries a marker line,
`// SDLC-REPOSITORY-INIT-SCRIPT v1: ...`; a `scripts/init.mjs` without it is not an sdlc init script and a bind never
replaces it. It is one Node.js file that imports `node:` modules only, holds no sdlc code and no path into an sdlc home,
installation or checkout, and is refreshed by every bind, which is why it should not be edited. `sdlc bootstrap` and its
setup script (the section above) remain as they are; the init script does the same install and setup and then also registers
the terminal.

A teammate, in a terminal of a fresh clone (any POSIX shell: sh, bash, zsh), runs:

```bash
eval "$(node scripts/init.mjs)"                              # install the pinned sdlc when it is missing, put sdlc on PATH
eval "$(node scripts/init.mjs --sdlc <checkout>)"            # obtain sdlc from a local checkout that contains the pinned commit
eval "$(node scripts/init.mjs --offline --ci --yes)"         # the options of the setup script
node scripts/init.mjs --print-id                             # print the bundle id the binding pins and nothing else
node scripts/init.mjs --help                                 # every option and exit code
```

- **The bundle installed.** When `<home>/<id>` is installed with the pinned hash, the script fetches, builds and installs
  nothing, uses no network and changes no file of the bundle. `<home>` is `$SDLC_HOME` when that is set and not empty,
  otherwise `~/.sdlc`.
- **The bundle missing.** It obtains, verifies and installs the bundle as the setup script does, with the same options
  (`--sdlc`, `--offline`, `--ci`, `--yes`, `--print-id`, `--help`), trust decision, sources in the same order (`--sdlc`, the
  first archive, a clone of the source URL) and exit codes (`2`, `10` to `16` and `1`), and removes its temporary
  directory on success, on failure and on SIGINT, SIGTERM and SIGHUP.
- **The setup and the PATH.** It runs `install.mjs --from-bundle` of the bundle in the clone (the shim, the registry entry,
  the four Git hooks and the `info/exclude` line), then runs the bound bundle's `scripts/init.mjs` (the machine-wide
  `init.mjs` of "One terminal, one repository") in the clone and prints on standard output only the shell code that script
  prints: `<home>/bin` the first entry of PATH, once. Every message goes to standard error. `<home>/current.json` is
  written only when none exists (the setup's rule), so two clones bound to two bundles each run their own bundle.
- **A failure.** The script prints nothing on standard output and one line on standard error that names the cause and the
  fix, and exits non-zero, so evaluating its output leaves PATH as it was. `--help` and `--print-id` print on standard
  output, as the setup script does.
- **`--sdlc <checkout>`.** The checkout must contain the pinned commit; it need not be checked out at it. At the pinned
  commit it is built in place; checked out at another commit, the pinned commit is built from a temporary clone of it that
  shares its objects, with no network. The checkout is never written (no ref, HEAD, index, working tree or worktree
  changes). Only a repository that does not contain the commit exits `12`, with one line that names the commit and
  installs nothing; a directory that is not a Git checkout exits `1`.
- **An unpublished commit.** A binding records the commit it was built from and, from `origin`, the source URL; `install.mjs
  --bind` records no archive. A clone without an sdlc checkout can obtain the bundle only from that URL or an archive. When
  no remote-tracking branch of the checkout's `origin` contains the bound commit (or the checkout has no `origin`),
  `install.mjs --bind` still commits the binding and prints one warning line on standard error that names the commit and
  says that such a clone cannot install the bundle; the fixes are to push the commit, or to evaluate `node scripts/init.mjs
  --sdlc <checkout>` on a machine that has the checkout. A bound commit that such a branch contains prints no warning. The
  bind makes no network access, so what the remote holds is judged from the remote-tracking branches of the checkout.
- **`sdlc doctor`.** The `init` line is `ok` when the repository tracks `scripts/init.mjs`, and otherwise names the fix
  (`sdlc bind <id>` adds it). The `source` line is `ok` when the binding lists an archive or a source URL, and otherwise says
  that the bundle can be installed only from an sdlc checkout that holds the bound commit, names the commit and the fix.
- **The recovery lines.** The line of the shim (and so of the `pre-commit` and `pre-push` hooks) and of
  `<home>/bin/init.mjs` for a bundle a binding names that is not installed names the absolute path of the repository's
  `scripts/init.mjs` and `eval "$(node scripts/init.mjs)"` when the repository holds the script, and no init or setup script
  when it holds none; the shim's line always keeps the binding file, the bundle id and `bundle install`.

See also [Why init.mjs alone does not set PATH](#why-initmjs-alone-does-not-set-path), which says what `scripts/init.sh` and `--persist` add.

### Why init.mjs alone does not set PATH

A child process cannot change the environment of its parent. `node scripts/init.mjs` is a child of your shell, so whatever it does, the `PATH`
of the terminal that ran it stays as it was. Three things change a shell's `PATH`, and each is the shell's own action:

- **Evaluate the output.** `eval "$(node scripts/init.mjs)"` runs the shell code the script prints, in your shell, once.
- **Source `scripts/init.sh`.** `. scripts/init.sh [options]` does the same in one step. Every bind commits it beside `scripts/init.mjs`
  (an executable byte copy of `scripts/init-sh-template.sh`, with the marker line `# SDLC-REPOSITORY-INIT-SH v1`, refreshed by every
  bind and never replaced without the marker). It is POSIX shell code that holds no sdlc code, runs `node scripts/init.mjs` with your
  options in the current directory (so it works only at the root of a bound repository), evaluates the code that prints, and leaves your
  shell as it was: it unsets the variables it used, never changes your shell options, and a failure prints one line and returns the
  exit status of `init.mjs` without ending your shell. `--help` and `--print-id` print what `init.mjs` prints. Executed instead of
  sourced it prints `sdlc: init.sh must be sourced; fix: . scripts/init.sh` and exits 1; `-h` and `--help` still print its usage.
- **Read a startup file.** `node scripts/init.mjs --persist [--shell bash|zsh|sh] [--profile <file>] [--yes | --ci] [--dry-run] [--remove]`
  writes one block, from `# >>> sdlc >>>` to `# <<< sdlc <<<`, into the startup file of your shell (`~/.bashrc` for bash, `~/.zshrc`
  for zsh, `~/.profile` otherwise, or `--profile`), so that every new terminal has `<home>/bin` first on `PATH`. The block reads
  `${SDLC_HOME:-$HOME/.sdlc}` when the shell starts. It asks at the terminal (`/dev/tty`, never standard input) whether to write
  the file and then whether to link the skill (`sdlc skill install --tool claude`, default no); `--yes` answers both yes, `--ci`
  never asks and never writes, prints one line and exits 0, and without a terminal nothing is written and the exit status is 4. `--dry-run` prints the
  block and the file on standard error and writes nothing, and `--remove` deletes the block (with no block it asks nothing, changes nothing and exits 0). The write is safe: a symbolic link,
  also one whose target does not exist yet, is followed and kept, a file with one marker or the end before the start is refused ([unpaired marker](#unpaired-marker)), a lock
  directory `.sdlc-persist.lock` is held during the run, `<file>.sdlc.bak` keeps the original once, and an atomic rename keeps the
  file's mode. Nothing is written to standard output.

### One terminal, one repository

`<home>/bin/init.mjs` registers the shim on the PATH of one terminal. In a directory of a bound repository run:

```bash
eval "$(node "${SDLC_HOME:-$HOME/.sdlc}/bin/init.mjs")"
```

It reads the nearest `.sdlc/binding.json`, checks that the bundle it names is installed, and prints shell code (sh, bash,
zsh) that makes `<home>/bin` the first entry of that terminal's PATH, once. `sdlc` then runs the shim, and the shim runs the
bundle of the repository you are in, so two terminals in two repositories bound to two versions each run their own. It
writes no file: no startup file, no `~/.local/bin` link, no global PATH. Without a usable binding it prints nothing to
evaluate and exits 1 with one line that names the cause. `init.mjs --remove` prints the code that takes `<home>/bin` off
PATH again. A session started by a bundle's `launch.mjs` gets `<home>/bin` first on its PATH, once; a launch from a
checkout leaves PATH alone, except the launch of the checkout's own repository or of a repository bound to it, whose session
gets the checkout's `sdlc` first ("Developing sdlc itself").

### Commands

- `sdlc bind <id> [--allow-downgrade]` binds the repository to the installed bundle `<id>`: one commit on `main` or
  `master` that adds `.sdlc/binding.json` (`source` copied from `<home>/sources/<id>.json`, the repository id kept when
  there is one) and the repository's init script `scripts/init.mjs`, and removes the legacy pin and entry scripts. It
  commits nothing when the binding already names the bundle and the init script has the template's bytes and is
  executable, makes one commit that adds or updates only the script otherwise, never replaces a `scripts/init.mjs` without
  the marker line of the template, adds, refreshes and protects `scripts/init.sh` the same way (an executable copy of
  `scripts/init-sh-template.sh`, refused when HEAD holds one without its marker line or it has an uncommitted change; see "Why init.mjs alone does
  not set PATH"), links the remembered skill directories again ("Skill links") and, like `install.mjs --bind`, it refuses in the sdlc repository itself (a repository whose committed `package.json` is
  the sdlc package and that commits `schemas/`, a clone or a linked worktree alike), which is never bound to a bundle. In a
  repository bound to a checkout it replaces that binding and prints one warning line that records the checkout wrote may
  not validate with the bound version.
- `sdlc bind --checkout [<directory>] [--no-commit]` binds the repository to a local sdlc checkout in place of a bundle: one
  commit on `main` or `master` that changes only `.sdlc/binding.json`, keeping the repository id (`--no-commit` writes the
  file and leaves the commit to you). `<directory>` is written as given (absolute, `~/...`, or relative to the main
  checkout); without it the repository is bound to its own main checkout, which only the sdlc repository can be. It
  approves that checkout for the repository on this machine, and a run for a binding that already names it only approves,
  changing no repository file. With a `<directory>` it prints one warning line on standard error: behavior changes with the
  checkout, it may write records that an installed version cannot read, machines without it (CI) cannot run sdlc, and
  `sdlc bind <id>` goes back; an absolute path adds a line that it works on this machine only.
- `sdlc version [--json]` prints what runs: a bundle's id and version, or a checkout's directory, package version, commit
  and whether it has uncommitted changes, with the source (`pin`, `env`, `current` or `direct`); `--json` emits
  `sdlc-cli-version/v2`.
- `sdlc bootstrap [--path <file>]` writes the repository's own setup script (section "Setup for a teammate"); it makes no
  commit.
- `sdlc migrate [--dry-run | --rollback]` removes the legacy machine layout, or restores it (section "Migrating from the
  legacy layout").
- `sdlc unbind` commits the removal of `.sdlc/binding.json`, of either form, and nothing else, and commits nothing when none
  exists.
- `sdlc use <id|path>` writes `<home>/current.json` for an installed bundle. The one target is a bundle id or the path of a
  directory (`.` is the working directory): a directory names the bundle id that the nearest `.sdlc/binding.json` at or
  above it pins, and a target that is a valid bundle id is an id even when a directory has that name. It prints one line
  that names the bundle id and its version and, for a directory, the repository root and the binding file it read, and
  writes no other file but the remembered skill links, which it links again to the bundle `current.json` names ("Skill links"). A target that is neither a bundle id nor an existing directory, a directory at or below no
  binding, a malformed binding, a bundle that is not installed or not intact, and no target or more than one are one
  line on standard error and exit status 1, with `current.json` unchanged. A binding outranks `current.json`, so `use`
  inside a bound repository sets the machine default, which does not affect bound repositories, and does not refuse. A
  directory whose binding names a checkout has no bundle id and is refused.
- `sdlc completion <bash|zsh>` prints a shell completion script generated from the command catalog (section "CLI plumbing").
- `sdlc bundle prune`, `sdlc bundle pack`, `sdlc uninstall [--purge]` and the archive form of `sdlc bundle install` are described in
  "Prune, uninstall, pack and archive install" (after "Bundle install and list").
- `sdlc doctor [--verify]` prints one line for each of `binding`, `init`, `source`, `bundle`, `hooks`, `agents`, `registry`,
  `PATH` and `node`, each `ok (...)` or the problem with its fix, exits 1 when a check fails and writes nothing (it uses no
  network); `init` is `ok` when the repository tracks `scripts/init.mjs`, and `source` when the binding lists an archive or a
  source URL; `--verify` also checks the bytes of every listed bundle file. After those nine lines it prints a `launch` line
  (`ok`, or a `warn` when `~/.claude/agents` is a link into an sdlc source checkout, which a launch from the bound bundle does not use) and
  one `skill:<dir>` line for each skill directory that `sdlc skill install` remembered ("Skill links"). A `warn` line has the form
  `<name>: warn: <problem>; fix: <fix>`, does not change the exit status, and `--json` prints every line as one `sdlc-cli-checks/v1`
  document. In a repository bound to a checkout the `binding` line says that a live checkout is used and names its
  directory, `init`, `source` and `bundle` are `ok` with nothing to check, and the agents and `node` are checked against that
  checkout. `init` is `ok` when the repository tracks `scripts/init.mjs` and `scripts/init.sh`, and a failure when either is not tracked.

`--skill <dir>` (or `--skill=<dir>`) creates `<dir>/SKILL.md` as a symlink to the `SKILL.md` of the installed bundle
(`<home>/<id>/SKILL.md`; with `--link-source`, to this repository's `SKILL.md`); see `SKILL.md` §7 for details.

`--hooks` writes the sdlc managed block into the Git hooks of the repository, in the directory Git uses for its hooks
(`git rev-parse --git-path hooks`, `core.hooksPath` included). In a repository other than the sdlc repository (one whose
Git common directory is not that of the checkout holding the installer) it installs exactly four hooks, `pre-commit`,
`pre-push`, `post-merge` and `post-checkout`, and the blocks hold no path into an sdlc checkout or a bundle:

- **The call.** Each block runs `"${SDLC_HOME:-$HOME/.sdlc}/bin/sdlc.mjs" hook <name> "$@"`, the shim (section
  "Version-independent shim"), with the arguments Git passes and its standard input, only when `.sdlc/binding.json`
  exists in the work tree. The shim runs the `sdlc hook <name>` command of the bundle the binding pins, so each clone runs
  the checks of its own bound version, and teammates bound to different versions run their own validators.
- **Silent without a binding.** In a repository without `.sdlc/binding.json` all four hooks exit 0, print nothing and
  start no Node process; hook content outside the managed block still runs.
- **Fail closed.** With a binding, `pre-commit` and `pre-push` fail when the shim fails: when the bundle the binding pins
  is not installed the commit or push is blocked with the shim's line, which names the binding file, the bundle id and
  `bundle install`, and when the shim file itself is missing with one line that names it. `post-merge` and
  `post-checkout` never fail, so a merge or checkout is never turned into an error.
- **Binding-change notice.** When a merge or a checkout changes `.sdlc/binding.json`, `post-merge` and `post-checkout`
  print one notice line that names the file and, for each side, the bundle id or the checkout; when the bundle the new
  binding pins is not installed, the shim's missing-bundle line is printed instead, naming the fix. The notice is listed in
  `HOOK_NOTICES` of `scripts/git_hooks.mjs`.
- **`core.hooksPath`.** The hooks go into the directory `core.hooksPath` names. A directory that holds a file the
  repository tracks (a committed hooks directory) is left unchanged: the installer prints one warning line on standard
  error that names it and says its hooks must call `${SDLC_HOME:-$HOME/.sdlc}/bin/sdlc.mjs hook <name>`, reports no
  hooks, and completes its other steps.
- **Reinstall.** A rerun replaces the blocks of earlier installers (the dispatching blocks with an absolute dispatcher
  path, the no-op blocks of the other hooks and the legacy blocks), removes a hook file left with only its `#!/bin/sh`
  line, keeps every other line, and leaves the hooks byte-identical.
- **The `hook` commands.** `sdlc hook pre-commit`, `sdlc hook pre-push`, `sdlc hook post-merge` and
  `sdlc hook post-checkout` run the handler of that hook in the `scripts/git_hooks.mjs` of the installation they belong to
  (a bundle or a checkout), with the arguments Git passes, and exit with its status.
- **The sdlc repository itself** (and its linked worktrees) keeps the installation it had: 28 hooks, where `pre-commit`,
  `post-merge` and `pre-push` call `node <checkout>/scripts/git_hooks.mjs dispatch <name>` and the others hold a block that
  does nothing.

`tests/git-hooks/WI-0285.test.ts` proves the hooks against hand-written fixture bundles and a copy of the shim; the run
against a built bundle is `tests/install/WI-0287-terminal.test.ts` ("Installed and bound from a clean HOME, a clone works with
the checkout renamed away").

With `--link-source`, every run also links `~/.claude/agents` to this repository's `.claude/agents/`
(the sdlc agent definitions) unless `--no-agents` is given; a default run never touches `~/.claude/agents`.

Every run also registers the Git repository it runs in in the registry
`~/.sdlc/registry.json` (schema `sdlc-registry/v1`), which maps each repository id
to the roots of its clones. The id is the `repositoryId` of the
`.sdlc/binding.json` committed on the primary branch (`master`, otherwise `main`);
a repository without one gets a hash of its normalized origin URL, otherwise of
its root path. The directory name of a root is only its display slug, so two
repositories named `llm` in different directories both stay registered, and a
linked worktree is registered as its main checkout. Whenever `~/.sdlc/config.json`
holds a `repositories` map, as older installers wrote it, a run migrates the map
into the registry and removes it from that file, which keeps every other property:
also beside an existing registry, which a `--bind` run has already created for the
repository it binds, so a machine left with both is repaired by its next run. The
report's `registry.migrated` names the migration, with each entry's name, mapped
path, and the id and root it is registered under, and a `--dry-run` reports the
migration it would perform and writes neither file. A `config.json` that cannot be
migrated (not valid JSON, or a map entry that is not an absolute path) is refused,
and both files stay as they were.
`sdlc repository list` lists every registered root with its id and slug.

A registered repository can be used from anywhere with `--repository <name>` as
the first argument, where `<name>` is a repository id or the directory name of a
registered root, for example `sdlc --repository sdlc work-item list --json`. A
name that matches more than one registered root is reported as ambiguous and no
command runs; name the repository by its id or run the command in its directory.
While `~/.sdlc/registry.json` does not exist, `--repository` and the dependency
resolution read the `repositories` map of the sdlc configuration as before. See
`SKILL.md` §2 and §7.

`.sdlc/binding.json` (schema `sdlc-binding/v1`) is the only file a repository
commits to be bound to an sdlc version: a random `repositoryId` and the bundle it
uses (`sdlc.version`, `hash`, `id`, `source`, `archives`, `lockfileSha256`,
`node`), with no machine path, token or sdlc code. `src/core/repository-binding.ts`
reads and writes it, reads a repository that has only the legacy
`.sdlc/version.json` as `legacy` with a warning, and rejects a bundle id that
contains `/` or `..` or is not `<semVer>-<12 hex>` before any path is built from
it. `install.mjs --bind` and `sdlc bind <id>` (section "Installation") write and commit it, and `scripts/sdlc-shim.mjs`
(section "Version-independent shim") reads it to choose a bundle.

The schema set currently covers:

- work items and work-item assessments;
- task envelopes and task-specific intent/result contracts;
- requirements, references, evidence, and lifecycle vocabulary;
- research, decision, design, implementation, test-strategy, validation,
  review, rework, and delivery tasks; and
- classification and policy-review records.

## Migrating from the legacy layout

The legacy layout is what the installers before the bundles left: on each repository the pin `.sdlc/version.json` and the six
entry scripts of `.sdlc/scripts/`, on the machine the link `~/.claude/agents` into an sdlc source checkout, and an `sdlc`
entry in a PATH directory that is a link into one. The two halves are migrated separately:

- **The repository.** `node scripts/install.mjs --bind` (from a checkout) or `sdlc bind <id>` makes one commit on `main` or
  `master` that adds `.sdlc/binding.json` and removes the pin and the six entry scripts (section "Installation").
  `install.mjs --link-source` is its rollback: it commits the pin and the entry scripts again.
- **The machine.** `sdlc migrate` removes the links. It runs only from an installed bundle, through the shim
  (`${SDLC_HOME:-$HOME/.sdlc}/bin/sdlc migrate`), and removing links or `--dry-run` also needs `<home>/bin/init.mjs`, which
  the printed `eval` line runs (`--rollback` needs the installed bundle only); run by the CLI of a source checkout, or without
  `init.mjs`, it exits 1 with one line that names the cause and the fix and changes nothing.

`sdlc migrate` removes `~/.claude/agents` when it is a symbolic link into an sdlc source checkout, and each `sdlc` entry of a
PATH directory that is a symbolic link whose target resolves into one. A source checkout is a directory that holds
`.claude/scripts/sdlc-orchestrator-lib.mjs` and no `bundle.json`. When `~/.claude/agents` is a directory instead, it also
removes the version-suffixed agent copies that launches from an installed bundle left there before WI-0300 (section "Launch
from an installed bundle"): the regular files named `<agent><suffix>.md`, where `<agent>` is `sdlc-` followed by lowercase
letters and hyphens and `<suffix>` is `-<semVer>-<12 hex>`, the bundle id lowercased with each run of other characters one
hyphen (`sdlc-planner-0-12-3-0123456789ab.md`). Before it removes anything it writes the record
`<home>/migrations/<UTC timestamp>.json` (`sdlc-migration-record/v1`) with the path of each link and the text the link held
(a relative target stays relative) and the path of each copy it will remove (`removedFiles`; a record lists at least one link
or one file). It prints one line for each removal and the line
`eval "$(node "${SDLC_HOME:-$HOME/.sdlc}/bin/init.mjs")"`, which puts the shim on a terminal's PATH. It removes nothing else:
never another regular file (another agent definition, a development copy whose suffix starts with `-dev-`, a file of another
name), a directory, or a link that points elsewhere (a link into `<home>` included), and it changes no PATH, shell startup
file, repository, Git hook or `<home>/bin`. A machine without a legacy link or a copy gets one line and no record.
`sdlc doctor` reports the copies first: its `agents` line stays `ok` and names their number and `sdlc migrate`.

```bash
"${SDLC_HOME:-$HOME/.sdlc}/bin/sdlc" migrate --dry-run   # print what would be removed; write nothing
"${SDLC_HOME:-$HOME/.sdlc}/bin/sdlc" migrate             # record, then remove the links
"${SDLC_HOME:-$HOME/.sdlc}/bin/sdlc" migrate --rollback  # recreate the links of the newest record that is not rolled back
```

`sdlc migrate --rollback` recreates each recorded link with its recorded text and sets `rolledBackAt` in the record; it never
recreates a removed agent copy, which no launch uses any more, and passes over a record that lists no link. A path
that already is the link with the recorded text counts as restored, so the rollback combines in either order with
`install.mjs --link-source`, which links `~/.claude/agents` again, and a `migrate` after a rollback works again and writes a
second record. It exits 1 with one line, creating nothing and changing no record, when no record is left to undo or a
recorded path holds anything else. A directory at `~/.claude/agents`, such as one an earlier launch from a bundle filled with
agent copies, is such an occupant: remove that directory, then run the rollback again.

How the sdlc repository itself is developed against an installed sdlc is not decided by `sdlc migrate`, and the command never
runs as part of another command.

## Recovery messages

The shim, the Git hooks, `init.mjs`, `doctor`, the bootstrap script and `migrate` each report a failure as one line that
names the cause and the fix (`doctor` prints one line for each check; the preflight of `launch.mjs` prints one line for each
problem it finds). The causes and fixes, by the beginning of the line:

| Message | Printed by | Cause | Fix |
| ------- | ---------- | ----- | --- |
| `no bundle is chosen: SDLC_BUNDLE is not set, no .sdlc/binding.json is bound at or above <dir> and <home>/current.json does not exist` | the shim | Not in a bound repository, and no default bundle. | Run in a bound repository, bind it (`sdlc bind <id>`, `install.mjs --bind`), or choose a default with `sdlc use <id>` (or `sdlc use <path>` of a bound repository). |
| `<binding file, SDLC_BUNDLE or current.json> names bundle <id>, which is not installed in <home>` | the shim; the same line blocks `pre-commit` and `pre-push` | The bundle the binding pins is not installed on this machine. The line names the repository's init script, with its path and `eval "$(node scripts/init.mjs)"`, when the repository holds `scripts/init.mjs`. | Evaluate the repository's init script in the clone (`eval "$(node scripts/init.mjs)"`), or run `sdlc bundle install --bundle <directory>`. |
| `bundle <id> in <dir> is not intact` | the shim | A listed file of the installed bundle changed or is missing. | Make the bundle writable (`chmod -R u+w`), remove it and install it again. |
| `binding file <path> ... is not valid JSON` or `has no sdlc object` | the shim, `init.mjs` | `.sdlc/binding.json` was edited or damaged. | Restore it with Git, or rebind with `sdlc bind <id>`. |
| `SDLC_BUNDLE names bundle <id>, but the binding file <path> pins bundle <id>; refusing ...` | the shim | `SDLC_BUNDLE` names another bundle than the binding that applies to the run (the nearest one, or that of `--repository`). | Unset `SDLC_BUNDLE`, or pass `--force-binding-override` before the command to run the `SDLC_BUNDLE` bundle with a warning. |
| `--repository: repository "<name>" is not registered` or `--repository needs the registry ...` | the shim | The repository is not in `~/.sdlc/registry.json`. | Run `scripts/install.mjs` in that repository. |
| `SDLC_STRICT=1 refuses the bundle <id> that current.json names` | the shim | `SDLC_STRICT=1` and no binding chooses the bundle. | Bind the repository, or unset `SDLC_STRICT`. |
| `sdlc: <home>/bin/sdlc.mjs does not exist, so the pre-commit hook cannot run the checks ...` | the Git hooks | The shim is not installed on this machine. | Run the repository's setup script or the sdlc installer. |
| `no .sdlc/binding.json at or above <dir>, so no sdlc tool is bound to a repository here` | `init.mjs` | The terminal is outside a bound repository. | Change to a bound repository, or run `sdlc bind <id>` or `install.mjs --bind`. |
| `<binding> binds this repository to sdlc bundle <id>, which is not installed in <home>` | `init.mjs` | As above, for the terminal registration. The line names the repository's init script when the repository holds one. | Evaluate the repository's init script, or install it (`install.mjs` from a checkout of that version, or `sdlc bundle install --bundle <directory>`). |
| `<home>/<id>/bundle.json does not have the id and hash <binding> binds this repository to` | `init.mjs` | The installed bundle is another build than the binding pins. | Reinstall the bundle, or rebind with `sdlc bind <id>`. |
| `.sdlc/binding.json changed: this repository was bound to ...` | `post-merge`, `post-checkout` | A merge or checkout changed the binding. A notice, never an error. | If the new bundle is not installed, evaluate the repository's init script (`eval "$(node scripts/init.mjs)"`). |
| `sdlc: warning: the commit <commit> that the binding pins is on no remote-tracking branch of origin in <checkout> ...` | `install.mjs --bind` | The bound commit is on no remote-tracking branch of the checkout's `origin` (or there is no `origin`), so a clone without a checkout that holds it cannot install the bundle. The bind is committed. | Push the commit, or evaluate `node scripts/init.mjs --sdlc <checkout>` on a machine that has the checkout. |
| `init: ... is not tracked` | `doctor` | The repository tracks no `scripts/init.mjs`. | `sdlc bind <id>` adds it in one commit. |
| `source: the binding lists no archive and no source URL ...` | `doctor` | The bound bundle can be installed only from an sdlc checkout that holds the bound commit. | Bind from a checkout whose `origin` holds the commit, or evaluate `node scripts/init.mjs --sdlc <checkout>`. |
| `--bind is refused: scripts/init.mjs at HEAD ... is not an sdlc init script` | `install.mjs --bind`, `sdlc bind` | The repository has a `scripts/init.mjs` of its own, which a bind never replaces. | Move it, commit that, and bind again. |
| `<file> and <file> would be used in place of the definition of the same name of the installed bundle <dir>; rename or remove each file ...` | `launch.mjs` of a bundle | The repository's own `.claude/agents` holds a definition whose front-matter `name` is the name of a bundle agent, which Claude Code would use in place of the bundle's. | Rename or remove each file, or give it another `name`. |
| `~/.claude/agents is not linked to <dir>; run: node <sdlc>/scripts/install.mjs --link-source` | `launch.mjs` of a checkout | A launch from a source checkout of a repository that is neither the checkout's own nor bound to it needs the legacy link; the launch of the checkout's own repository, or of one bound to it, needs none, and refuses only a link to another directory. | Run that command, or launch from an installed bundle; for the checkout's own repository or one bound to it, remove the link. |
| `launch: warning: the build of <checkout> (dist/) is older than its sources on <branch> ...` | `launch.mjs` of a checkout, for its own repository | A tracked file of `src/`, or `tsconfig.json`, was modified after the newest file of `dist/`. | Run `yarn build` in that checkout. |
| `install: did not write the per-user repository file <path> from <source>: ...` | `install.mjs` | The legacy `.claude/sdlc-orchestrator.json` is not a JSON object, or its values are not valid configuration. | Move its values to the per-user repository file by hand. |
| `agents: ... would be used in place of the definition of the same name of the bound bundle ...; fix: rename or remove each file ...` | `doctor` | As the line for `launch.mjs` of a bundle above. | Rename or remove each file, or give it another `name`. |
| `agents: the agent definitions of the bound bundle <id> are missing: <dir> does not exist or holds no .md definition; fix: ...` | `doctor` | The bundle the binding names is not installed, or its `.claude/agents` is empty. | Install the bundle, or run `doctor` through an installed bundle. |
| `PATH: the first sdlc on PATH is ..., not the shim` or `PATH: no sdlc is on PATH, so the shim ... is not found; fix: ...` | `doctor` | The terminal did not register the shim, or a legacy `sdlc` comes first. See [sdlc is not found](#which-sdlc-not-found). | Run `. scripts/init.sh` in this terminal of a bound repository, and `node scripts/init.mjs --persist --yes` once; `sdlc migrate` removes a legacy link. |
| `migrate runs only from an installed bundle, and this sdlc is a source checkout` | `migrate` | `migrate` was run by the CLI of a checkout. | Run `${SDLC_HOME:-$HOME/.sdlc}/bin/sdlc migrate`. |
| `<home>/bin/init.mjs does not exist, so the line that puts the shim on a terminal's PATH would not work` | `migrate` | The home has no `init.mjs`. | Run `scripts/install.mjs` from a checkout of sdlc, then `migrate` again. |
| `there is no migration record to roll back in <home>/migrations` | `migrate --rollback` | `migrate` removed no link, or every record is rolled back. | Nothing to undo. |
| `cannot roll back <record>: <path> is a file` or `... is a directory ...; remove it and run migrate --rollback again` | `migrate --rollback` | A recorded path holds something else, such as a directory of agent copies that an earlier launch wrote. | Remove it, then run the rollback again. |
| `sdlc: no sdlc binding for <path>; fix: sdlc bind` | `sdlc launch`, `sdlc skill install` | There is no `.sdlc/binding.json` at or above the directory (exit 3). See [no binding](#no-binding). | `cd` to a bound repository, or run `sdlc bind <id>`. |
| `sdlc: init.sh must be sourced; fix: . scripts/init.sh` | `scripts/init.sh` | The script was executed (`./scripts/init.sh`, `bash scripts/init.sh`) and cannot change the `PATH` of its parent. See [init.sh must be sourced](#init-sh-must-be-sourced). | Source it: `. scripts/init.sh`. |
| `skill:<dir>: warn: <dir>/SKILL.md links into <target>, not the bound bundle; fix: sdlc skill install --dir <dir>` | `doctor` (`sdlc skill status` prints `sdlc: <problem>; fix: <fix>`) | The skill link points into another bundle or a source checkout. See [skill link is stale](#skill-stale). | `sdlc skill install --dir <dir>`. |
| `skill:<dir>: warn: <dir>/SKILL.md is a regular file, not a link; fix: sdlc skill install --dir <dir> --force` | `doctor` (`sdlc skill status` prints `sdlc: <problem>; fix: <fix>`) | The skill is a copy of a SKILL.md. See [skill copy](#skill-copy). | `sdlc skill install --dir <dir> --force` (the file is kept as `SKILL.md.sdlc.bak`). |
| `skill:<dir>: warn: skill directory <dir> is missing; fix: sdlc skill install --dir <dir>` | `doctor` (`sdlc skill status` prints `sdlc: <problem>; fix: <fix>`) | A remembered skill directory or its SKILL.md was deleted. See [skill missing](#skill-missing). | `sdlc skill install --dir <dir>`. |
| `sdlc: <file> has an unpaired sdlc marker; fix: remove the lines between the markers by hand, then re-run` | `scripts/init.mjs --persist` | The startup file holds exactly one of the lines `# >>> sdlc >>>` and `# <<< sdlc <<<`, or the end before the start. See [unpaired marker](#unpaired-marker). | Remove the marker lines by hand, then run `node scripts/init.mjs --persist` again. |

The init script (`scripts/init.mjs` of a bound repository) and the bootstrap script (`scripts/install.mjs`) each end with one line and one exit code: `2` invalid binding,
`10` bundle not installed while `--offline`, `11` authentication failure, `12` not the pinned commit, `13` archive or bundle
mismatch, `14` build failure, `15` untrusted source (answer the one-time decision, or pass `--yes`), `16` unsupported
Node.js (run with a Node that satisfies `sdlc.node`), and `1` any other failure (sections "Setup for a teammate" and "The
repository init script"; for the init script `12` means that the checkout given with `--sdlc` does not contain the pinned
commit). `sdlc doctor [--verify]` checks the binding, init script, source, bundle, hooks, agents, registry, PATH and node of a
repository and prints the fix of each check that fails.

The acceptance suite of the installer series, `tests/install/WI-0290-acceptance.test.ts`, runs a bound clone with its
checkout renamed away (the CLI, the hooks, a launch, the commands of the agent definitions and schema validation), scans the
sdlc home, `~/.claude` and the clone's hooks for the checkout's path, compares everything Git tracks before and after an
install, and runs two clones bound to two versions at the same time. `tests/install/WI-0290.test.ts` proves `sdlc migrate`.

<a id="which-sdlc-not-found"></a>
### `sdlc` is not found

```text
PATH: no sdlc is on PATH, so the shim <home>/bin/sdlc is not found; fix: run `. scripts/init.sh` in this terminal of a bound repository, and `node scripts/init.mjs --persist --yes` once so that every terminal has it
```

This terminal has no `<home>/bin` on its `PATH` (a program cannot set it for its parent: see "Why init.mjs alone does not set PATH"). Run `. scripts/init.sh` at the root of the bound repository for this terminal, and `node scripts/init.mjs --persist --yes` once for every new terminal.

<a id="no-binding"></a>
### No binding

```text
sdlc: no sdlc binding for <path>; fix: sdlc bind
```

`sdlc launch` and `sdlc skill install` found no `.sdlc/binding.json` at or above the directory. Change to a bound repository, or bind this one with `sdlc bind <id>`.

<a id="init-sh-must-be-sourced"></a>
### init.sh must be sourced

```text
sdlc: init.sh must be sourced; fix: . scripts/init.sh
```

A script cannot change the `PATH` of the shell that runs it, so `scripts/init.sh` was executed in vain. Source it with `. scripts/init.sh`.

<a id="skill-stale"></a>
### Skill link is stale

```text
skill:<dir>: warn: <dir>/SKILL.md links into <target>, not the bound bundle; fix: sdlc skill install --dir <dir>
```

The link names another bundle or a source checkout. `sdlc skill install --dir <dir>` replaces it.

<a id="skill-copy"></a>
### Skill is a copy

```text
skill:<dir>: warn: <dir>/SKILL.md is a regular file, not a link; fix: sdlc skill install --dir <dir> --force
```

A regular file is never replaced without `--force`, which keeps it as `SKILL.md.sdlc.bak`.

<a id="skill-missing"></a>
### Skill directory is missing

```text
skill:<dir>: warn: skill directory <dir> is missing; fix: sdlc skill install --dir <dir>
```

The directory, or its SKILL.md, was deleted. `sdlc skill install --dir <dir>` creates it again.

<a id="unpaired-marker"></a>
### Unpaired marker

```text
sdlc: <file> has an unpaired sdlc marker; fix: remove the lines between the markers by hand, then re-run
```

`--persist` refuses a startup file with one marker line only, or the end marker before the start marker, and changes nothing. Edit the file by hand, then run `node scripts/init.mjs --persist` again.

## Planned direction

The future application will ship a default process catalog and allow repository
or user process directories to be registered, for example through a future
configuration mechanism such as:

```text
~/.sdlc/
./.sdlc/
```

Those processes will be YAML or JSON definitions consumed through the public
`langgraph-exec` package. The application layer will own process registration,
CLI interaction, work-item/task persistence, and status reporting; the process
definitions will own declarative topology and state flow.

## Schema validation

The schemas are JSON Schema 2020-12 documents. Validate the complete tree with
the locally installed schema validator:

```bash
HOME="$PWD/.schema-validate-home" env -u SDLC_CONFIG schema-validate \
  --root schemas \
  $(find schemas -type f -name '*.schema.json' -print | sort)
```

The command points HOME at a directory that does not exist and removes
SDLC_CONFIG, so schema-validate does not load the home registry
(`~/.schema-validate/config.json`), which can list another checkout's `schemas`
directory and would make every schema `$id` a duplicate in a linked worktree.

Schema validation establishes static contract evidence only. It does not prove
runtime execution, provider availability, process completeness, persistence,
deployment, or production readiness.

## Runtime dependencies

sdlc installs, builds and runs from a clone of this repository alone, and from a copy of the built package in another
directory: nothing it needs at runtime is found in a sibling directory, on `PATH`, or in another checkout. Two pieces
of code that used to come from outside the package are vendored into it, and every package the runtime files import is
declared in `dependencies` of `package.json` (`yaml`, `yargs`, `simple-git` and `ajv`), so it resolves from the
package's own `node_modules`.

- **The schema validator** lives in `src/vendor/schema-validate/`, a copy of the library and CLI of the
  `schema-validate` package of the json-schema-authoring repository (without its tests). `yarn build` compiles it into
  `dist/vendor/schema-validate/`, and `bin/schema-validate.js` runs its CLI. `src/core/work-item-validation.ts` uses that
  launcher, found relative to the package root, for work-item, task and schema-document validation, and loads the
  vendored classes in process. It looks for no `schema-validate` on `PATH`; only the `SDLC_SCHEMA_VALIDATE` environment
  variable selects another executable. Its dependency `ajv` is declared in `dependencies`.
- **The configuration resolution** lives in `src/core/configuration-files.ts`: `ConfigError` and `resolveConfigJson`,
  with the helpers they call, taken from the `nodejs-common` repository. `src/core/configuration.ts` imports them, and
  `package.json` and `yarn.lock` no longer name that package.

Both were vendored instead of declared as dependencies for two reasons. Neither sibling repository commits its build
(`dist/` is gitignored in both), so a Git dependency on either one installs source that has not been compiled. And the
registry names `schema-validate` and `nodejs-common` belong to unrelated public packages, so a registry dependency by
name would install the wrong code. Vendoring leaves sdlc one self-contained repository, which `yarn install
--frozen-lockfile`, `yarn build` and `yarn test` handle without a sibling directory, and which a bundle can later
package.

The vendored copies are updated by hand. `src/vendor/schema-validate/VENDORED.md` names the source repository, the
commit the copy was taken at and the one change made to `cli/main.ts`; the header comment of
`src/core/configuration-files.ts` names the commit of the configuration code. To refresh a copy, replace the files with
those of the new source commit, reapply the listed differences, record the new commit in the same two places, and run
`yarn typecheck`, `yarn build` and `yarn test`.

## Bundle build

`scripts/build-bundle.mjs` builds the bundle: a relocatable, content-addressed copy of everything sdlc needs at runtime.
It is a build step only: the script changes no file of the checkout it belongs to, `sdlc bundle install` (next section)
installs a built bundle, and only the shim (`scripts/sdlc-shim.mjs`, last section) and the commands of an installed bundle read
the files of an installed one. `--final-home <directory>` replaces `--final-path` with `<directory>/<id>`, which `install.mjs`
uses to give the bundle the path it is installed at (the two options are exclusive).

```bash
node scripts/build-bundle.mjs --out <directory> [--final-path <absolute path>]
```

- `--out <directory>` is required. The build creates the directory, or uses an existing empty one, and refuses a
  directory that is not empty or lies inside the checkout.
- `--final-path <absolute path>` is the path the bundle will have where it is used. It defaults to the output directory
  with its symbolic links resolved. It replaces the placeholder `{{SDLC_HOME}}` and stands in the rewritten derivation of
  the sdlc root (see below), so it, or the output directory when it is the default, may not contain a quote, a backtick,
  a `$`, a backslash or a line break.

The build reads the tracked files of the `HEAD` commit of the checkout (an uncommitted edit and an untracked file are not
in the bundle) into a temporary directory outside the checkout, runs `yarn install --frozen-lockfile` there, compiles
with `yarn build --sourceMap false` (so no source map names the excluded `src` or a directory), and then runs
`yarn install --frozen-lockfile --production` in a second temporary directory that holds only the commit's
`package.json` and `yarn.lock`. A failing step makes the build exit 1 with a message on standard error and leaves no
`bundle.json` in the output directory; `yarn` is found on `PATH`.

The bundle holds exactly `bin`, `dist`, `scripts`, `schemas`, `SKILL.md`, `package.json`, `.claude`, `config`,
`node_modules` and `bundle.json`. Its `.claude` holds `agents`, `hooks` and `scripts` only, so `src`, `tests`, `.docs`,
`.git`, worktrees, `.claude/settings*.json` and the dev repository's own `.sdlc/config.json` are left out.
Its `package.json` is the commit's without `devDependencies`, written as two-space JSON with a final line feed, and its
`node_modules` is the production install. `config/defaults.json` is a neutral orchestrator configuration (an empty
`commitTrailer` and no `gates`); nothing reads it yet.

In the bundle's text files of `.claude/agents`, `.claude/hooks`, `.claude/scripts` and `scripts`, the build replaces
the placeholder `{{SDLC_HOME}}` with the final path. In the agent definitions it also replaces the text
`$(cd "$HOME/.claude/agents" && pwd -P)` with `<final path>/.claude/agents`, so the guard, state-script, CLI and
and CLI expressions of the agents resolve to the bundle and no agent derives the sdlc root from `~/.claude/agents`.
Nothing reads the placeholder at runtime yet, and the source files keep it.

The content hash is the sha256 over one line for each file of the bundle except `node_modules` and `bundle.json`,
sorted bytewise by path: `<path> NUL <mode> NUL <sha256 of the file's bytes>` ended by a line feed, where the mode is
`755` when the file has an execute bit and `644` otherwise, followed by the line `yarn.lock NUL 644 NUL <sha256 of the
commit's yarn.lock>`. The bytes are those the build produced before replacing any text, so the trimmed `package.json`
and the compiled `dist` files are hashed as written and the final path does not enter the hash. `node_modules` is
represented by the lockfile digest and not hashed byte by byte, so the hash reproduces across operating systems. No
clock, host name or absolute path enters it: two builds of one commit in different directories give the same hash. The
bundle id is `<semVer>-<hash12>`: the `package.json` version, a hyphen and the first 12 hex characters of the hash.

`bundle.json` is written last and has the closed schema `sdlc-bundle/v1`
(`schemas/sdlc-bundle/v1/sdlc-bundle.schema.json`): `schema`, `id`, `version`, `hash`, `lockfileSha256`, `node` (the
`engines.node` range), `platform` (`<process.platform>-<process.arch>` of the build, because `node_modules` may hold
platform-specific packages), `sourceCommit` (the full hash of the `HEAD` commit), `builtAt` (the committer time of that
commit as an ISO 8601 UTC time, not the time of the build, so that two builds of one commit write the same value; it is
not part of the hash) and `files`, with one entry for each file except `node_modules` and `bundle.json`: its `path`,
`mode`, `sha256` (the digest the hash uses) and `installedSha256` (the digest of the file as it is in the bundle, which
differs from `sha256` only for a file in which the build or the install replaced text). The `bundle.json` of an archive
written by `sdlc bundle pack` also has `portable: true` (section "Prune, uninstall, pack and archive install"); a build
and an installed bundle never have it.

A bundle can be moved or its source checkout renamed or deleted: its `bin/cli.js`, `scripts/git_hooks.mjs` and
`scripts/launch.mjs` run from the bundle's own files. `tests/build-bundle.test.ts` proves this on a fixture repository
with a fake `yarn`; the real `yarn` build, which needs the network or a yarn cache, is recorded in the work item's
implementation result.

## Bundle install and list

`sdlc bundle install --bundle <directory> [--json]` installs a built bundle (a directory that holds the manifest
`bundle.json`, as `scripts/build-bundle.mjs` writes it) into `<home>/<id>`, where `<id>` is the `id` of its manifest,
`<semVer>-<hash12>`. `<home>` is `$SDLC_HOME` when that variable is set and not empty, otherwise `~/.sdlc`, so a bundle
lands in `~/.sdlc/<semVer>-<hash12>`. `SDLC_HOME` replaces `~/.sdlc` for the bundle directory and for the user configuration
files (see Configuration layers). The command reports `created`, or `unchanged`
when the id is already installed.

After it installed the bundle or found it installed, the command links the skill directories remembered by `sdlc skill install` again to the
SKILL.md of that bundle ("Skill links"); a deleted directory and a regular SKILL.md are left as they are, and the output and the exit status do not change.

- **Verification.** Before it installs, and before it reports `unchanged`, the command checks the bundle it works on:
  `bundle.json` validates against the schema `sdlc-bundle/v1`, its `id` is the version, a hyphen and the first 12 hex
  characters of its `hash`, the `hash` is recomputed by the formula of the build from the `sha256` entries of `files` and
  `lockfileSha256`, and every listed file is a regular file (never a symbolic link) with the bytes of its
  `installedSha256` and the execute bit its `mode` states. `node_modules` is not hashed and is copied as it is. A source
  bundle or an installed directory that fails the check makes the command exit 1 with one line on standard error that
  names the id and the first disagreement, and nothing changes.
- **Staging and atomicity.** A new id is copied into a unique directory under `<home>/.staging` (symbolic links are
  copied as links and never followed, `bundle.json` last), verified again, made read-only (the write bits of every file
  and subdirectory are removed, the execute bits stay), and renamed to `<home>/<id>` in one step. The root directory of
  the bundle is made read-only after the rename, because a directory that cannot be written cannot be renamed. A crash
  leaves no `<home>/<id>`, only an unreferenced directory under `.staging`. Concurrent installs of one id converge: the
  one whose rename finds the directory removes its own staging directory, verifies the installed bundle and reports
  `unchanged`, so exactly one reports `created`.
- **Immutability.** An installed bundle cannot be written: nothing can be changed, created or deleted in it, and every
  file stays readable. To remove one, make it writable first (`chmod -R u+w <home>/<id>`). The command never modifies an
  installed directory, and `unchanged` writes nothing.
- **Paths.** A bundle built with a final path keeps it: `bundle install` does not rewrite the paths a bundle was built
  with, and the `--final-path` of its build stays as built.
- **Portable form.** A source whose `bundle.json` has `portable: true`, the content of an archive that `sdlc bundle pack`
  wrote (given with `--archive`, or extracted and given with `--bundle`), holds no final path: every listed file has the
  bytes of its `sha256`. The install puts the final path `<home>/<id>` into the staged copy, exactly as the build does,
  and writes its `bundle.json` without `portable` and with the new `installedSha256` digests, before the staged copy is
  verified and renamed, so no `<home>/<id>` ever exists without the final path, and the installed files are those of a
  build with `--final-home <home>`. The id and the hash do not change. A final path that holds a quote, a backtick, a `$`,
  a backslash or a line break, and a portable `bundle.json` whose `installedSha256` differs from the `sha256` of a file,
  exit 1 with one line on standard error and create nothing in the home.

`sdlc bundle list [--json]` lists the bundles installed in `<home>`: the directories named `<semVer>-<hash12>` that hold
a `bundle.json`, in ascending order of id, each with its size in bytes (the sum of the sizes of the regular files below
it, symbolic links not followed) and the registered repositories that reference it. `.staging`, plain files and other
directories are ignored, and an empty or absent home lists nothing. A bundle is referenced by a registered repository
(an entry of `repositories` in the sdlc configuration, see `sdlc --repository`) when `.sdlc/version.json` in the
committed tree of that repository's primary branch has a `version` equal to the `version` of the bundle; this is the
version pin that exists today. A bundle that no registered repository references is printed as `unreferenced`, and a
repository whose path does not exist, or whose pin is absent or not valid, references nothing and does not fail the
command.

With `--json`, `bundle install` prints `schema`, `status` (`created` or `unchanged`), `id`, `version` and `path`, and
`bundle list` prints `schema`, `home` and `bundles` (each with `id`, `version`, `path`, `sizeBytes` and `referencedBy`),
as the closed schemas `sdlc-cli-bundle-install/v1` and `sdlc-cli-bundle-list/v1` (`schemas/sdlc-cli-bundle-install/v1`
and `schemas/sdlc-cli-bundle-list/v1`). `install.mjs` and `sdlc bind` bind a repository to one and `install.mjs` links the shim
(section "Installation"). `tests/bundle-install.test.ts` proves both commands on fixture bundles; the install of a bundle built with the
real `yarn` is recorded in the work item's implementation result.

### Prune, uninstall, pack and archive install

`sdlc bundle prune [--yes] [--keep <n>] [--json]` lists, and with `--yes` removes, the installed bundles that nothing needs.
Without `--yes` it is a dry run: it prints one line `<action> <id> <reason>` for every installed bundle and writes nothing
(no bundle is removed and no file or directory of the home is created or changed). A bundle is kept when `<home>/current.json`
names it (`current`), or when the `sdlc.id` of the `.sdlc/binding.json` committed at the HEAD of the main checkout, at the HEAD
of any linked worktree, or at the tip of the primary branch (`master`, otherwise `main`) of a repository registered in
`~/.sdlc/registry.json` names it (`referenced`); of the other bundles the newest `--keep` (default 2) are kept
(`newest-unreferenced`), by the modification time of the bundle directory, ties by id, and the rest are removed
(`unreferenced`). With `--yes` each bundle to remove is checked against the references once more right before its removal,
so a bundle that a repository came to reference meanwhile is kept and reported as `referenced`, and it is removed by one
rename into `<home>/.staging` followed by a deletion, so a shim that starts meanwhile finds a bundle whole or absent. When the
references cannot be determined (`--keep` is not a non-negative integer, the registry or `current.json` is not valid, or a
binding committed at one of those places is not a valid binding) the command exits 1 with one line on standard error and
removes nothing.

`sdlc uninstall [--purge] [--json]` removes what sdlc put on the machine and nothing else: each `sdlc` entry in a directory
of `PATH` that is a symbolic link whose target lies inside `<home>`, the managed hook blocks that call the shim
`<home>/bin/sdlc.mjs` from the four hooks of every repository registered in `~/.sdlc/registry.json` (only the lines of the
block; a hook file left with nothing but its `#!/bin/sh` line is removed), and the registry file. With `--purge` it also
removes every installed bundle of `<home>`. It never touches a regular file at a `PATH` location, a link that points
elsewhere, a hook line outside a shim block, a managed block that does not call the shim (the dispatching blocks of the sdlc
repository), a committed `.sdlc/binding.json` or any other file of a repository, so a bound repository keeps its binding. It
does not remove `<home>/bin`, `current.json`, `sources`, a shell startup file or the legacy layout.

`sdlc bundle pack --id <id> [--out <file>] [--json]` verifies the installed bundle `<home>/<id>` against its manifest and
writes it as a gzip-compressed tar archive (default `./<id>.tar.gz`) of directories and regular files with names relative
to the bundle root; it reports the archive path and its sha256. Symbolic links are not archived and never followed, so the
links of `node_modules` are missing from a bundle installed from an archive. An id that is not installed, or a bundle that
fails the verification, writes no archive and exits 1.

The archive is **portable**: it holds no path of the machine that built or packed the bundle. Every file that `bundle.json`
lists is written with the bytes of its `sha256` entry, as they were before the build put the final path into it, and the
archived `bundle.json` has `portable: true` and an `installedSha256` equal to the `sha256` of every file; the install puts
the final path of the installing home in place ("Portable form" above). The archive of a bundle built by an sdlc that has
this form holds a `bin/cli.js` that installs it with `bundle install` from the extracted directory, so a machine needs
Node.js and the archive, neither `yarn` nor an sdlc checkout. A CLI from before the portable form refuses such a
`bundle.json`, whose schema is closed. So the archive that `bundle pack` writes of a bundle built before this form is
installed only by `bundle install --archive` of an sdlc that has the form, not by the init or bootstrap script, which run
the CLI of the bundle they obtained. The same bundle always gives the same archive, and because `builtAt` is the committer
time of the source commit, two builds of one commit on one machine pack to the same bytes. Two cases refuse the bundle,
with one line on standard error that names the file and no archive written: a listed file that cannot be brought back to
the bytes of its `sha256` (a bundle built for another final path than `<home>/<id>`), and a native file in `node_modules`
(a name ending in `.node`, or an ELF, Mach-O or PE binary), which would tie the archive to one platform.

`sdlc bundle install --archive <file> --expect-hash <sha256> [--json]` installs the bundle in such an archive as `--bundle`
installs a directory, but only when the sha256 of the archive file (the `archives[].sha256` of a binding) equals
`--expect-hash`, a value of 64 lowercase hex characters that is compared before any member is read. Every member must be a
directory or a regular file with a relative name without a `..` segment: an absolute, `..`, symbolic-link, hard-link or other
special member, a wrong, malformed, repeated or missing hash, and an archive whose content does not verify against its
`bundle.json` install nothing, create nothing in the home and write nothing outside it. The members are extracted into a
temporary directory outside the home that is removed afterwards. `--expect-hash` is the only check of `node_modules`, which
`bundle.json` does not list: a tampered `node_modules` file is caught by the archive hash and by nothing else.

`sdlc bundle install --archive <file> --print-id` checks the archive as the install does (the members, the manifest and, when
`--expect-hash` is given, the archive hash), prints the bundle id on one line of standard output and installs nothing. The
id is the cache key of a CI job that caches `<home>/<id>`:

```sh
# The binding records the sha256 of the archive; the archive is stored where the CI job can read it.
HASH=<archives[].sha256 of .sdlc/binding.json>
ID="$(sdlc bundle install --archive ./sdlc.tar.gz --print-id --expect-hash "$HASH")"
# Cache the directory "${SDLC_HOME:-$HOME/.sdlc}/$ID" under the key "sdlc-$ID". On a cache miss install it:
sdlc bundle install --archive ./sdlc.tar.gz --expect-hash "$HASH"
```

With `--json`, `bundle prune` prints `schema`, `home`, `dryRun`, `keep` and `bundles` (each with `id`, `action` and `reason`),
`bundle pack` prints `schema`, `id`, `archive`, `sizeBytes` and `sha256`, and `uninstall` prints `schema`, `home`, `purge`,
`pathLinks`, `hooks`, `registry` and `bundles`, as the closed schemas `sdlc-cli-bundle-prune/v1`, `sdlc-cli-bundle-pack/v1`
and `sdlc-cli-uninstall/v1` (`schemas/sdlc-cli-bundle-prune/v1`, `schemas/sdlc-cli-bundle-pack/v1` and
`schemas/sdlc-cli-uninstall/v1`). `tests/bundle-lifecycle/WI-0289.test.ts` proves the four commands on fixture homes,
repositories, `PATH` directories and archives.

## Version-independent shim

`scripts/sdlc-shim.mjs` is the file that `sdlc` on `PATH` runs: `install.mjs` installs it as `<home>/bin/sdlc.mjs` and links
it as `<home>/bin/sdlc` (section "Installation"). It is one Node.js script that imports only `node:` built-in modules and
holds no sdlc logic: it chooses an installed bundle `<home>/<id>`, which it verifies, or the checkout that a binding names,
and runs its `bin/cli.js`. `<home>` is `$SDLC_HOME` when that variable is set and not empty, otherwise `~/.sdlc`, as for
`bundle install`; the shim takes it from the environment and never from the place its own file is in, so only a binding
leads it into a checkout, and it writes no file.

- **Resolution order.** The first of these that applies chooses the bundle, and no later one is consulted:
  1. `SDLC_BUNDLE`, the id of an installed bundle (source `env`), unless a binding applies to the run (the binding of the
     repository `--repository` names, otherwise the nearest one) and pins another id: the shim then refuses, see
     "Refusing a conflicting `SDLC_BUNDLE`" below;
  2. a leading argument `--repository <name>`, the `.sdlc/binding.json` of the repository registered under that id or
     directory name in `~/.sdlc/registry.json`, the file `sdlc --repository` reads (source `pin`); a name that matches
     no root, more than one root or a root without a binding file is refused and the binding of the working directory
     is not used instead;
  3. the nearest `.sdlc/binding.json` found walking up from the working directory (source `pin`); the legacy
     `.sdlc/version.json` is not a source;
  4. `<home>/current.json` (source `current`), a closed document of the schema `sdlc-current/v1`
     (`schemas/sdlc-current/v1`) with the `schema` and the `id` of an installed bundle. The shim writes one warning line
     on standard error, naming `current.json`, and runs the bundle; with `SDLC_STRICT=1` it exits 1 with one line that
     names `SDLC_STRICT` and runs nothing. With a binding file or `SDLC_BUNDLE`, `SDLC_STRICT` changes nothing.
  When nothing resolves the shim exits 1 with one line and runs nothing; it never falls back to a default bundle.
- **A checkout binding.** A binding whose `sdlc` member is `{"kind": "checkout"}`, with an optional `directory` and no other
  member (no `commit`, `tag` or `version`: a fixed version is a bundle binding), is used wherever a bundle binding would be
  (source `pin`). Without `directory` it names the repository's own main checkout; otherwise `~/...` is below the home
  directory, an absolute path is itself and any other path is relative to the main checkout, so that the worktrees of a
  repository resolve to the same directory. Before it runs, the shim checks that the directory exists, that it is a Git
  checkout of the package `sdlc` with `bin/cli.js`, that it has a build (`dist/cli/main.js`), and that the pair of the main
  checkout and the checkout is approved in `<home>/checkout-approvals.json` (`sdlc-checkout-approvals/v1`). Each failure is
  one line with its fix, exit status 1, and nothing runs. No file of a checkout is verified. `SDLC_BUNDLE` beside a checkout
  binding is refused like a conflicting one unless `--force-binding-override` is given.
- **The branch-behind line.** A branch cut before a schema change reached the primary branch can hold records that a newer
  checkout rejects. When `sdlc work-item validate` or `sdlc task validate`, run by a checkout and not by an installed bundle,
  reports findings in a working tree whose branch does not contain the tip of the primary branch, one more line on standard
  error says that the branch is behind it and names the fix: `git rebase <primary>`, or `git merge <primary>` on a
  `<ID>-planning` branch. Standard output and the exit status do not change.
- **Approval.** `sdlc bind --checkout` is the only writer of the approvals. A clone of a bound repository, and a binding that
  comes to name another directory, run nothing until it was run there; the linked worktrees of an approved repository need
  no approval of their own. The shim runs `bind --checkout` with the CLI of the checkout the command names, whatever the
  repository is bound to and whether that checkout is approved, so the command works from the refused state.
- **Refusing a conflicting `SDLC_BUNDLE`.** A bundle other than the pinned one can write work-item records, schemas
  and task records that the pinned version's validation then rejects, so a stray exported variable must not choose it
  silently. When `SDLC_BUNDLE` is set and not empty, a binding applies to the run and its `sdlc.id` differs from the id
  of `SDLC_BUNDLE`, the shim exits 1 with one line on standard error that names both ids and the flag
  `--force-binding-override`, and runs no bundle. `--force-binding-override` is accepted among the leading arguments,
  in either order with `--repository <name>` and before the command: with it the shim runs the bundle of `SDLC_BUNDLE`
  and prints one warning line on standard error that names both ids, and it does not pass the flag to the bundle. With no
  conflicting `SDLC_BUNDLE` (none set, equal to the binding's id, or no binding applies) the flag has no effect and
  nothing is printed. The flag is a command-line flag only: no environment variable forces the override.
- **Verification.** Before the bundle runs, its `bundle.json` must be valid JSON whose `id` is the id chosen, with a
  binding its `hash` must equal the binding's `sdlc.hash`, the hash must follow from the manifest by the formula of the
  build (the `sha256` entries of `files` and `lockfileSha256`), and every listed file, `bin/cli.js` included, must be a
  regular file with the bytes of its `installedSha256`. A bundle named by `SDLC_BUNDLE` or `current.json` has no binding
  and is checked against its own manifest alone. A file edited together with its `installedSha256` entry is not
  detected, and `node_modules` is not hashed.
- **Forwarding.** The bundle runs as `node <home>/<id>/bin/cli.js` with the arguments as given (a leading
  `--repository <name>` included, `--force-binding-override` removed), the working directory, the standard streams and the environment of the shim. The
  shim exits with the bundle's status, forwards `SIGINT`, `SIGTERM` and `SIGHUP` to it, and ends because of the same
  signal when the bundle does. It writes nothing of its own on a successful run, apart from the `current.json` warning.
- **Refusals.** A bundle that the resolution names and that is not installed, a binding file, `current.json` or
  registry that is unreadable, is not valid JSON or names no valid id (`<semVer>-<12 lowercase hex>`, so `../outside`
  is refused before a path is built), and a bundle that fails the verification each exit 1 with one line on standard
  error and run nothing. The line for a missing bundle names the binding file, `SDLC_BUNDLE` or `current.json` that
  named it, the bundle id and the fix: for a binding, the repository's init script (its path and `eval "$(node
  scripts/init.mjs)"`) when the repository holds `scripts/init.mjs`, and `bundle install` in every case.
- **`sdlc version [--json]`.** With `version` as the first argument (after the leading `--repository <name>` and
  `--force-binding-override`, in either order)
  the shim answers itself and does not run the bundle: it resolves and verifies the bundle as for any other run and
  prints one line with what runs, its `version` and the source of the resolution (`env`, `pin` or `current`), or with
  `--json` one line of the closed schema `sdlc-cli-version/v2` (`schemas/sdlc-cli-version/v2`): `schema`, `kind`,
  `version` and `source`, with `id` for a bundle and `directory`, `commit` and `dirty` for a checkout. Run directly with
  `node <root>/bin/cli.js version`, the command reports its own root with the source `direct`. `version --help`,
  `--version` and every other command are forwarded.

Two repositories pinned to different bundles run their own bundle at the same time against one home: the shim keeps no
state. `tests/sdlc-shim.test.ts` proves the shim on copies run against hand-written fixture bundles with stub CLIs; the
end-to-end run against a built bundle is in `tests/install/`.

## Launch from an installed bundle

`node <home>/<id>/scripts/launch.mjs [--repository <path>]` of an installed bundle (see "Bundle install and list") starts
the orchestrator for a repository with the agents of that bundle. A sdlc root that holds `bundle.json` is a bundle; a launch
from a source checkout is unchanged: it still requires `~/.claude/agents` to link to the checkout's `.claude/agents`,
passes no `--add-dir` or other agent-loading argument and exports no `SDLC_HOME`. The one exception is the launch of the checkout's own
repository, the sdlc repository itself, or of a repository bound to that checkout, which needs no link ("Developing sdlc
itself"). In a repository bound to a checkout, `sdlc launch` runs that checkout's `scripts/launch.mjs`, which treats the
repository as its own, without the stale-build line.

- **Agents.** A launch from a bundle starts `claude --add-dir <bundle root> --agent sdlc-claude-entry`, with the directory
  `<home>/<id>` named once (`--add-dir` takes the directory that holds `.claude/agents`, here the bundle's root, not the agents
  directory itself) and the plain entry agent. It never passes `--agents` (the agent set would exceed the operating system's
  argument limit) and rewrites no definition: every agent runs under its plain name, with the bundle's own guard hook.
  `--dry-run` prints the same command. A spike with the real Claude Code, recorded in the implementation result of WI-0284,
  showed that definitions reachable only through `--add-dir` start with `--agent`, resolve as subagents, run their PreToolUse
  hook, keep the entry agent's `Agent(...)` allowlist and win against a same-named definition in `~/.claude/agents`.
- **Nothing is written, nothing is checked.** The launch writes nothing to `~/.claude/agents`, and neither reads nor checks
  whether that path is a link, so a machine on which `~/.claude/agents` links into the sdlc checkout (the layout
  `install.mjs --link-source` leaves, which a launch from a checkout needs for a repository that is neither the checkout's own
  nor bound to it) can launch a bound repository. It writes nothing into the repository either:
  no copy, no link, and no `.gitignore` or `info/exclude` entry for agents. The definitions stay in the installed bundle.
- **Shadowing refusal.** Claude Code resolves a definition by its front-matter `name`, and a definition of the repository's own
  `.claude/agents` wins against one that `--add-dir` adds. The launch, the dry run included, therefore refuses (exit 1, one
  line, nothing started or written) while a `.md` file directly in the repository's `.claude/agents` has the `name` of a
  bundle definition (a bundle definition's name is its file name without `.md`); the line names each such file and says to
  rename or remove it, or to give it another `name`. A definition with another name is no problem.
- **Trusted folder.** Claude Code runs the frontmatter hooks of an agent definition, the guard among them, only when the
  folder the definition came from is trusted, and a folder added with `--add-dir` is not trusted by default (the recorded run
  of WI-0300 saw the hooks skipped for an untrusted bundle). A launch from a bundle, the dry run included, therefore checks
  before it starts `claude` that `~/.claude.json`, where Claude Code records the folders it trusts, has a `projects` entry with
  `hasTrustDialogAccepted: true` for `<home>/<id>` or a parent of it. When it has none, the launch exits 1 without starting
  anything or writing anything, names the exact directory and gives two fixes: rerun the same launch with `--trust`, or run
  `claude` once in that directory and accept the trust prompt. `--trust` writes the trust itself: it sets
  `hasTrustDialogAccepted` to true in the `projects` entry of that one directory, keeps every other key and value, creates the
  file when it is absent and replaces it atomically; with `--dry-run` it writes nothing and prints the entry it would write. A
  `~/.claude.json` that cannot be parsed is never overwritten: the launch names the file and exits 1, with or without
  `--trust`. A directory that is already trusted is unchanged, and `--trust` has no effect on a launch from a source checkout.
  `node <home>/<id>/scripts/launch.mjs --help` describes every option, `--trust` included.
- **What `--add-dir` loads.** The probe of WI-0300 with Claude Code 2.1.335 found that `--add-dir <dir>` loads the agent
  definitions of `<dir>/.claude/agents`, the skills of `<dir>/.claude/skills` and the commands of `<dir>/.claude/commands`; it
  does not load `<dir>/CLAUDE.md`, `<dir>/.claude/CLAUDE.md`, a root `SKILL.md`, `<dir>/.claude/settings.json`,
  `<dir>/.claude/settings.local.json` (neither its environment nor its hooks) or `<dir>/.mcp.json`; and it grants read access
  to the files below `<dir>` without a prompt (edit access was not established, and the files of an installed bundle are
  read-only on disk). An installed bundle's root holds `.claude/agents`, `.claude/hooks` and `.claude/scripts` and neither
  `.claude/skills` nor `.claude/commands`, so the bundle root is named as it is, no other directory is added, and the session
  loads from the bundle its agent definitions and nothing else that Claude Code loads.
- **Earlier copies.** Launches before WI-0300 (WI-0284) wrote version-suffixed copies of the definitions into
  `~/.claude/agents`. Nothing uses them now: `sdlc doctor` reports them and `sdlc migrate` removes them and records their
  paths (section "Migrating from the legacy layout"). `sdlc doctor`'s `agents` line checks that the bound bundle's
  `.claude/agents` holds definitions and that the repository shadows none of them, and no longer fails for a
  `~/.claude/agents` link.
- **Baked paths.** The guard hook and script commands in a bundle's definitions carry absolute paths: those the build
  bakes in (`--final-path`, which must equal the directory `bundle install` puts the bundle in), or, for a bundle
  installed from a portable archive, those `bundle install` puts in. So every snippet runs with the source checkout renamed
  away and without a `~/.claude/agents` link.
- **`SDLC_HOME`.** The claude session receives `SDLC_HOME`: the value of the variable when it is set and not empty,
  otherwise `<HOME>/.sdlc`, next to `SDLC_ORCHESTRATOR_REPOSITORY` and `CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH`.

- **`sdlc launch`.** `sdlc launch [options] [-- <extra claude arguments>]` runs `node <home>/<id>/scripts/launch.mjs` of the bundle that
  the nearest `.sdlc/binding.json` at or above the working directory (or the `--repository` path, or the repository that a leading `sdlc --repository <name>` selects) names, so you never type a bundle id
  or a path. Every argument after `launch` reaches the launcher unchanged and in order; the launcher keeps the working directory and
  the terminal (standard input, output and error are inherited); SIGINT, SIGTERM, SIGHUP and SIGQUIT are forwarded, and when the
  launcher dies by a signal the command ends by the same signal. Otherwise it exits with the launcher's status. `--repository` is
  read once to choose the binding and forwarded once; given twice it exits 2 and starts nothing. Without a binding it exits 3 with
  the line `sdlc: no sdlc binding for <path>; fix: sdlc bind` ([no binding](#no-binding)), and a bound bundle that is not installed
  exits 1 with one line. `sdlc launch --dry-run` runs every check and prints the command; `sdlc config show --origin` prints the
  configuration that the options default to.

`tests/install/WI-0300.test.ts`, `tests/launch-bundle.test.ts` and `tests/agent-definitions/WI-0284.test.ts` prove it on bundles
built and installed in temporary directories with a stub `claude`; the runs of the real Claude Code are recorded in the
implementation results of WI-0284 and WI-0300.

## Skill links

`sdlc skill install [--dir <path>]... [--tool claude|cline] [--force]` makes `<dir>/SKILL.md` a symbolic link to
`<home>/<id>/SKILL.md` of the bundle the repository is bound to (`<checkout>/SKILL.md` when it is bound to a checkout), for
each directory given, creating the directory when it is
missing. `--tool claude` means `~/.claude/skills/sdlc` and `--tool cline` means `~/.cline/skills/sdlc`; `--dir` accepts
any directory, and for one inside the repository's working tree the command prints a note on standard error that the link is
machine-specific and must not be committed. It prints one line for each directory: `created`, `unchanged` or `replaced` (a link
that points elsewhere, for example into a source checkout, is replaced). A regular `SKILL.md` is refused with exit 1 and nothing
changes; `--force` copies it to `<dir>/SKILL.md.sdlc.bak` and replaces it. Without a binding the command exits 3
([no binding](#no-binding)), and without `--dir` and `--tool` it is a usage error (exit 2).

Every directory given is remembered, as an absolute path and once, in `<home>/skills.json` (`sdlc-skill-directories/v1`); the
command never writes `<home>/config.json`. `sdlc use`, `sdlc bind` and `sdlc bundle install` link the remembered directories again to
the bundle they select, after their own work succeeded and without changing their output, so the links follow the bundle; a deleted
directory and a regular file are passed over. `sdlc skill status [--json]` lists the remembered directories, one `skill:<dir>` check
for each, in one of four states: `current` (the link names the SKILL.md of the bundle `sdlc` runs), `stale` (it links elsewhere,
see [skill link is stale](#skill-stale)), `copy` (a regular file, see [skill copy](#skill-copy)) and `missing` (see
[skill missing](#skill-missing)). `sdlc doctor` prints the same checks after its own nine lines, as `warn` lines, and `--json` of
both commands prints one `cli-checks/v1` document.

## Developing sdlc itself

The sdlc repository is developed with the installed model by one rule: **the sdlc repository is bound to its own checkout
and runs from its main checkout, never from a bundle** (its `.sdlc/binding.json` is `{"kind": "checkout"}` with no
directory; `install.mjs --bind` and `sdlc bind <id>` refuse it), while every other repository on the machine runs what its
own binding names. `sdlc` in the repository and its linked worktrees runs the main checkout's build; to run a worktree's
own code, run `yarn build` and then `node ./bin/cli.js` there. The development mode is what a launch of the checkout's own
repository does (a repository bound to that checkout is launched the same way, without the stale-build line); everything else
is as the sections above describe.

**Binding the repository to itself.** Once on a machine, in the main checkout:

1. `yarn build`, so that the checkout has a build.
2. `node scripts/install.mjs`, which installs the current shim: an older installed shim refuses the new form of the
   binding, so the shim comes first.
3. `sdlc bind --checkout`, which commits `.sdlc/binding.json` and approves the checkout on this machine.

Another clone of the repository runs `sdlc bind --checkout` once to approve itself; where the binding is committed already,
it changes no file.

- **The launch needs no link.** `node <checkout>/scripts/launch.mjs`, run for the repository that shares the Git common
  directory of the source checkout it runs from, or for a repository whose binding names that checkout, does not need
  `~/.claude/agents` to link to the checkout (that link blocks every bundle launch on the machine). While `~/.claude/agents` is not a link, a launch that is not a dry run
  writes into it, as regular files and creating the directory, one copy of each of the checkout's agent definitions under
  the suffix `-dev-<8 hex characters of the sha256 of the checkout's path>`, and starts the suffixed entry agent. The
  suffix goes on the `name:` value, the entry agent's `Agent(...)` list and the guard hook's `--agent` value, and no copy that an earlier bundle launch wrote looks like it (its suffix starts with `-` and a digit). In each copy
  the root derivation `$(cd "$HOME/.claude/agents" && pwd -P)` is replaced by the checkout's own `.claude/agents`
  directory, so the guard and every script command of a copy run the checkout's files as they are at each run, never a
  snapshot. A launch from a bundle writes nothing there, so the development copies never block it. While `~/.claude/agents` is a
  link to the checkout's own `.claude/agents` the launch runs as before (no copy, the unsuffixed entry agent); a link to any
  other directory is the error `~/.claude/agents is not linked to <dir>`. A dry run writes nothing, and the launch writes
  nothing into the checkout's working tree. A launch from a source checkout of any other repository, one that is not bound to
  that checkout, is unchanged: it still requires the link, writes no copy and leaves PATH as it was.
- **The session's `sdlc`.** The same launch, with or without the link, starts claude with a PATH whose first entry, held
  once, is the directory `sdlc-orchestrator/bin` of the repository's Git common directory. Its executable `sdlc` runs the
  checkout's `bin/cli.js` with its arguments, so the agents of the session run the CLI of the checkout's current build.
  The directory is inside `.git`, so `git status` of the checkout never reports it.
- **The stale-build line.** The launch prints one warning line, `launch: warning: the build of <checkout> (dist/) is older
  than its sources on <primary branch> ...`, naming `yarn build`, when a file tracked under `src/`, or `tsconfig.json`, was
  modified after the newest file under `dist/`. It is printed also by `--dry-run`, and never for another repository, one
  bound to the checkout included.

**The delay of each component.** Each component runs the merged master after this delay:

| Component | Runs the merged master | Why |
| --------- | ---------------------- | --- |
| The orchestrator scripts, the agent guard, and the handler of the Git hooks | At the merge | The main checkout holds them, and each run reads them from there. |
| The CLI, and what the scripts take from `dist/` (the repository identity, the hooks' CLI) | After the post-merge `yarn build` | The merge train and the integrator run `yarn build` in the main checkout after a merge when `sdlcSourceRepository` names it (`sdlc config show`); without that setting, the developer runs it. |
| The agent definitions, and the Monitors the dispatcher started | At the next launch | The copies are written at each launch, and a Monitor keeps running the code it started with. |

**The steps after a merge.** The merge itself is the integrator's or the merge train's. A developer then:

1. In the main checkout, runs `yarn build` unless `sdlcSourceRepository` names it and the post-merge build has run (the
   stale-build line says when it has not).
2. When the agent definitions, the dispatcher or one of its scripts changed, ends the orchestrator session and runs
   `node scripts/launch.mjs` again, so that the definitions are copied and the Monitors restart (`--take-over` replaces a
   stale entry lock).
3. To move another repository to a bundle of the new master, runs `node <checkout>/scripts/install.mjs --bind` in that
   repository, on `main` or `master` (it builds the bundle of the checkout's `HEAD`, installs it and commits the binding;
   `sdlc bind <id>` binds an installed bundle); teammates run the repository's own setup script ("Setup for a teammate").
   How releases are tagged, and what is planned for them, is in [`.docs/release-methodology.md`](.docs/release-methodology.md).

**What an agent inside the sdlc repository may rebuild.** An agent may run `yarn build` in its own worktree, for its
gates, and the integrator and the merge train run it in the main checkout after a merge. An agent never builds, installs,
binds or selects a bundle, never runs `install.mjs`, never changes `~/.sdlc` or `~/.claude`, and never relaunches the
orchestrator. This is a rule of the process: no guard enforces it.

**The per-user repository file.** A writing run of `install.mjs` (neither `--dry-run` nor `--link-source`, and not
refused) creates `<sdlc home>/repositories/<slug>-<id8>/config.json`, the per-user layer of "Configuration layers", when
that file does not exist and the repository has a legacy `.claude/sdlc-orchestrator.json`: the file in its main checkout,
otherwise the version its primary branch last committed before a commit deleted it. The file is an `sdlc-config/v2` layer
with the keys of the legacy file that `sdlc-config/v2` defines and that the `.sdlc/config.json` committed on the primary
branch does not set. The run prints one line on standard error naming the file and where its values came from. An existing
file is never overwritten, and without a legacy file nothing is written.

`tests/sdlc-development/WI-0295.test.ts` proves the launch, the PATH, the stale-build line and the per-user file with
fixture checkouts, a stub `claude`, and a temporary HOME and sdlc home.

## Configuration layers

One function resolves the sdlc configuration for the CLI and for `scripts/launch.mjs` (the orchestrator) alike. It merges
six layers, lowest first (objects member by member; arrays and single values replace what the lower layers set), and
every layer is checked against the closed schema `sdlc-config/v2`:

| # | Origin | File |
| - | ------ | ---- |
| 1 | `defaults` | `config/defaults.json` of the sdlc root: the neutral, complete values that ship with sdlc (no gate, no trailer) |
| 2 | `user` | `<sdlc home>/config.json` |
| 3 | `user-repository` | `<sdlc home>/repositories/<slug>-<id8>/config.json`: per user, never committed |
| 4 | `repository` | `.sdlc/config.json` as committed on the repository's primary branch |
| 5 | `environment` | `config.json` in the directory `SDLC_CONFIG` names |
| 6 | `flags` | the options of `launch.mjs` (`--gate`, `--review-rounds`, ...) |

`<sdlc home>` is `$SDLC_HOME` when that variable is set and not empty, otherwise `~/.sdlc`. In layer 3, `<slug>` is the
directory name of the repository's main checkout and `<id8>` the first 8 characters of its repository id, the identity
`sdlc repository list` shows, so every linked worktree of a repository reads the same file.

- **Team policy and machine scope.** The committed `.sdlc/config.json` holds the team policy keys only: `gates`,
  `reviewRounds`, `strategyRounds`, `stewardEvery`, `stabilityImproverEvery`, `staleLock`, `acceptance`, `scoring` and
  `modelPolicy` (the path of a model-policy file; SKILL.md section 7 describes the contract). Every other
  key (`caps`, `urgentCaps`, `planner`, `advisor`, `gateConcurrency`, `commitTrailer`, `schemaRegistryRoot`,
  `repositoryRoot`, `repositories`, `sdlcSourceRepository`, `modelFunction`) is machine scope: it is rejected in the committed file, with a message that names the
  file and the key, and accepted in the user files. A developer keeps their own caps, models and commit trailer in
  `<sdlc home>/repositories/<slug>-<id8>/config.json`, and a repository that uses npm can set `gates` there (or commit
  them in `.sdlc/config.json`) instead of repeating `--gate` at every launch.
- **Precedence.** The committed file is read from the primary branch (`master`, otherwise `main`), never from a working
  tree or another branch, and it wins over the per-user repository file: the team's policy holds on every machine. Only
  `sdlc config show` reads it among the CLI commands, so a broken team file never fails `work-item validate` in a Git hook.
- **Dev-only roles.** `sdlcSourceRepository` (an absolute path, `null` by default, user files only) names the sdlc
  source repository. With it, the roles that file sdlc requests (`mode` `source`) queue their drafts in that
  repository's `.claude/.scratch/sdlc-work-item-new/requires-approval/`, and the steward edits there. Without it
  (`proposal-only`) they write drafts to `<sdlc home>/repositories/<slug>-<id8>/drafts/`, which the request filer does
  not file, and the steward edits nothing. `STATE filing-target` prints the mode and the directory and exits 1 for a
  setting that names no Git repository. The steward lock is `<sdlc home>/steward/sdlc-steward.lock/` and the sdlc
  repository's steward state is `<sdlc home>/steward/state.json`; no sdlc checkout is needed.
- **The old file.** `.claude/sdlc-orchestrator.json` is no longer read. `scripts/launch.mjs` refuses to launch a
  repository whose main checkout still holds it while the resolved `gates` are empty, and names the two files to move
  its values to: the policy to `.sdlc/config.json`, the caps, models and trailer to the per-user repository file.
- **Seeing the result.** `sdlc config show [--origin] [--json]` prints the effective configuration of the repository the
  command runs in, one line per value (`<JSON Pointer> = <value>`), with `--origin` the layer that supplied it, or with
  `--json` the `cli-config-show/v1` document: the layers read, the configuration and the origins. `launch.mjs
  --print-config` prints the same document, naming `flags` as the origin of the options given. Neither writes anything.
- **The session.** The effective configuration of a running session is stored in
  `<git-common-dir>/sdlc-orchestrator/config.json`. `session.json` beside it records only the launch options
  (schema `orchestrator-session/v1`, no path of a layer), so an edit to a layer file applies at the next dispatch
  classification under the options; an edit that makes a layer invalid keeps the last valid configuration and is
  reported as a `config-invalid` attention entry. A session recorded by an earlier build keeps its stored configuration.

## License

sdlc is under the PolyForm Noncommercial License 1.0.0; the terms are in `LICENSE.md`. Any noncommercial purpose is
permitted. Commercial use, including a company's internal commercial development, needs a separate written license first:
contact Michael Handschuh at mchandschuh@gmail.com or (215) 783-8519. To build something that has no sales yet, please
get in touch too: such a license is almost always free of charge until the first sales. `NOTICE.md` holds the
`Required Notice:` line that the license obliges everyone who passes sdlc on to pass on with the terms.
