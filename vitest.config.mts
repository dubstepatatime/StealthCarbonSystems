import path from 'node:path'
import { configDefaults, defineConfig } from 'vitest/config'

export default defineConfig({
  resolve: {
    alias: {
      // `server-only` throws outside a React Server environment; tests run in plain Node.
      'server-only': path.resolve(import.meta.dirname, 'tests/stubs/server-only.ts'),
      '@': path.resolve(import.meta.dirname),
    },
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    // tests/postgres needs a real server: `pnpm test:pg` (vitest.pg.config.mts).
    exclude: [...configDefaults.exclude, 'tests/postgres/**'],
    testTimeout: 20_000,
    restoreMocks: true,
  },
})
