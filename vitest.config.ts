import { defineConfig } from "vitest/config";

// Test layers from PRD section 10.1. Each project has its own glob so that
// `npm run test:unit` never boots real services and `test:integration` never
// passes on mocks alone.
export default defineConfig({
  test: {
    coverage: {
      provider: "v8",
      reporter: ["text-summary", "lcov"],
      reportsDirectory: "coverage",
      include: ["packages/*/src/**/*.ts", "apps/runner/src/**/*.ts", "apps/web/src/**/*.{ts,tsx}", "examples/*/src/**/*.ts"],
    },
    projects: [
      {
        test: {
          name: "unit",
          include: [
            "packages/*/test/**/*.unit.test.ts",
            "apps/runner/test/**/*.unit.test.ts",
            "apps/web/test/**/*.unit.test.ts",
            "examples/*/test/**/*.unit.test.ts",
            "scripts/test/**/*.unit.test.ts",
          ],
          environment: "node",
        },
      },
      {
        test: {
          name: "smoke",
          include: ["tests/smoke/**/*.test.ts", "packages/*/test/**/*.smoke.test.ts"],
          testTimeout: 180_000,
          hookTimeout: 180_000,
          fileParallelism: false,
        },
      },
      {
        test: {
          name: "integration",
          include: [
            "tests/integration/**/*.test.ts",
            "packages/*/test/**/*.integration.test.ts",
            "examples/*/test/**/*.integration.test.ts",
          ],
          testTimeout: 180_000,
          hookTimeout: 180_000,
          fileParallelism: false,
        },
      },
      {
        test: {
          name: "recovery",
          include: ["tests/recovery/**/*.test.ts", "packages/*/test/**/*.recovery.test.ts", "apps/runner/test/**/*.recovery.test.ts"],
          testTimeout: 240_000,
          hookTimeout: 240_000,
          fileParallelism: false,
        },
      },
    ],
  },
});
