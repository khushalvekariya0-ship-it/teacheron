import { defineConfig } from "vitest/config";

/** The site's main flows against the built site (npm run test:flows). See tests/flows/setup.ts. */
export default defineConfig({
  test: { include: ["tests/flows/**/*.test.ts"], environment: "node", globalSetup: "tests/flows/setup.ts", testTimeout: 60_000, hookTimeout: 90_000, bail: 0 },
});
