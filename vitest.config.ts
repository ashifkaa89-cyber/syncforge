import { defineConfig } from 'vitest/config'

export default defineConfig({
  plugins: [
    {
      name: 'external-node-sqlite',
      resolveId(id) {
        if (id === 'node:sqlite' || id === 'sqlite') return { id: 'node:sqlite', external: true }
      },
    },
  ],
  test: {
    environment: 'node',
    testTimeout: 40_000,
    hookTimeout: 30_000,
    include: ['tests/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json-summary', 'lcov'],
      include: ['src/server/**/*.ts'],
      exclude: ['src/server/index.ts'],
      thresholds: {
        lines: 70,
        statements: 70,
        functions: 60,
        branches: 55,
      },
    },
  },
})
