/**
 * Vitest setup file (WI-0283): remove SDLC_HOME from the test process when a test file starts.
 *
 * SDLC_HOME names the sdlc home, where the configuration layers `<sdlc home>/config.json` and
 * `<sdlc home>/repositories/<slug>-<id8>/config.json` live and the bundles are installed. A developer's shell, or an
 * orchestrator session (which exports it once WI-0284 lands), may have it set; a test that reads the configuration
 * would then read a real sdlc home. Without it the home is `<HOME>/.sdlc`, and tests/support/git-config-isolation.ts
 * has pointed HOME at an empty temporary directory. A test that needs an sdlc home sets SDLC_HOME to a directory of
 * its own, and children it starts inherit the environment it passes them.
 */
delete process.env.SDLC_HOME;
