import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // The live guard fails any test that accesses the repository's own .docs/work-items data.
    // The Git isolation keeps the user's global and system Git configuration away from every Git process.
    setupFiles: ['tests/support/live-work-items-guard.ts', 'tests/support/git-config-isolation.ts'],
  },
});
