import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    setupFiles: ["./test/setup.ts"],
    // Route tests sign in and render full pages; on a loaded machine or CI
    // runner an occasional test passes the 5s default and flakes, which would
    // block a deploy for no real reason.
    testTimeout: 15000,
  },
});
