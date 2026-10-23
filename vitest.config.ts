import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: [
      'scripts/**/*.test.ts',
      'packages/**/*.test.ts',
      'probes/**/*.test.ts',
    ],
  },
});
