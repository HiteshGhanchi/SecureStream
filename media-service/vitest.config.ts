import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'unit',
          include: ['tests/**/*.test.ts'],
          exclude: ['tests/**/*.int.test.ts'],
        },
      },
      {
        // Against a real Postgres (DATABASE_URL); migrations are applied once, tables emptied per test.
        test: {
          name: 'integration',
          include: ['tests/**/*.int.test.ts'],
          globalSetup: ['tests/integration-setup.ts'],
          fileParallelism: false,
        },
      },
    ],
  },
})
