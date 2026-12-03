import { devNull } from 'node:os';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    // Fails the run when a test leaves an object store or lease in the OS temp folder.
    globalSetup: ['test/global-setup.ts'],
    testTimeout: 60_000,
    // Worker startup is slow on small machines; too many at once makes it time out.
    maxWorkers: 4,
    // Keep tests independent of the developer's global/system git config.
    env: {
      GIT_CONFIG_GLOBAL: devNull,
      GIT_CONFIG_NOSYSTEM: '1',
    },
  },
});
