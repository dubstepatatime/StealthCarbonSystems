// The Postgres suite (`pnpm test:pg`): tests/postgres against a real server named by TEST_DATABASE_URL.
// The default suite (vitest.config.mts) runs on PGlite, which runs one transaction at a time, so it cannot
// show the locks the app takes across server instances.
import path from 'node:path'
import { defineConfig } from 'vitest/config'

if (!process.env.TEST_DATABASE_URL) {
  throw new Error('TEST_DATABASE_URL is not set. The Postgres suite needs a server and a role that may create databases, for example TEST_DATABASE_URL=postgres://user:password@127.0.0.1:5432/postgres pnpm test:pg')
}

export default defineConfig({
  resolve: {
    alias: {
      'server-only': path.resolve(import.meta.dirname, 'tests/stubs/server-only.ts'),
      '@': path.resolve(import.meta.dirname),
    },
  },
  test: {
    environment: 'node',
    include: ['tests/postgres/**/*.test.ts'],
    globalSetup: ['tests/postgres/setup.ts'],
    // The files share one database; one at a time keeps one file's agents out of another's claims.
    fileParallelism: false,
    testTimeout: 30_000,
    restoreMocks: true,
  },
})
