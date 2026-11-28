import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Fails any test that accesses the repository's own .docs/work-items data.
    setupFiles: ['tests/support/live-work-items-guard.ts'],
  },
});
