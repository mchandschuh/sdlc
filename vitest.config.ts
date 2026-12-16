import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Agents keep temporary files, such as exported base commits, in .claude/.scratch/<id>/ of their
    // worktree; test files there are never collected. vitest's default exclude list stays in effect.
    exclude: [...configDefaults.exclude, '.claude/.scratch/**'],
    // Several agents run the suite at the same time (implementers, reviewers, rebasers, the integrator), so one run uses at
    // most two worker processes. `--maxWorkers` on the command line still wins.
    maxWorkers: 2,
    minWorkers: 1,
    // The live guard fails any test that accesses the repository's own .docs/work-items data.
    // The Git isolation keeps the user's global and system Git configuration away from every Git process, and the
    // sdlc home isolation removes SDLC_HOME, so no test reads a real sdlc home.
    setupFiles: ['tests/support/live-work-items-guard.ts', 'tests/support/git-config-isolation.ts', 'tests/support/sdlc-home-isolation.ts'],
  },
});
