import { defineConfig } from 'vitest/config'
import path from 'path'

// Read-only checks against a real database (scripts/audit), chosen by
// DATABASE_URL. Never part of `npm test`. No setup files, so no reset and no
// schema push ever runs against that database.
export default defineConfig({
  test: {
    environment: 'node',
    include: ['scripts/audit/**/*.audit.ts'],
    fileParallelism: false,
    testTimeout: 90 * 60 * 1000,
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, '.'),
    },
  },
})
