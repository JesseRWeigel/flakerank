import { defineConfig } from 'vitest/config';
import FlakeRankReporter from '../../src/reporter.mjs';

export default defineConfig({
  test: {
    include: ['t/**/*.test.js'],
    setupFiles: ['./setup.mjs'],
    reporters: [
      new FlakeRankReporter({
        outDir: process.env.FLAKERANK_OUT ?? '.flake-runs',
      }),
    ],
  },
});
