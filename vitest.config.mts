import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const path = (p: string) => fileURLToPath(new URL(p, import.meta.url));

/** Quick checks of the rules on their own (npm test): no database, server or internet needed. */
export default defineConfig({
  resolve: { alias: { "@": path("./src"), "server-only": path("./tests/unit/server-only.ts") } },
  test: { include: ["tests/unit/**/*.test.ts"], environment: "node", env: { STRIPE_WEBHOOK_SECRET: "whsec_unit", MONGODB_URI: "", CLAMAV_HOST: "" } },
});
