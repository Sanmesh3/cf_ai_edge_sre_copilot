import { defineConfig } from "vitest/config";

// Unit tests cover the pure diagnostic, validation and triage logic.
// They run in Node and don't need a Cloudflare account.
export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node"
  }
});
