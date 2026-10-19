import { defineConfig } from 'vitest/config'
import path from 'path'

// One-off data loads (scripts/load-roster). Never part of `npm test`: they
// write to a real database, chosen by DATABASE_URL. No setup files, so no
// reset and no schema push ever runs against that database.
export default defineConfig({
  test: {
    environment: 'node',
    include: ['scripts/load-roster/**/*.loader.ts'],
    fileParallelism: false,
    testTimeout: 30 * 60 * 1000,
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, '.'),
    },
  },
})
