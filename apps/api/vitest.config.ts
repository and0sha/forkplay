import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    fileParallelism: false,
    testTimeout: 30000,
    hookTimeout: 30000,
    env: {
      ENABLE_DEV_AUTH: "true",
      ENABLE_WEBHOOK_SIMULATOR: "true",
    },
  },
});
