import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Unit tests cover the diagnostic, validation, triage, monitoring and rate
// limiting logic, and the transcribe endpoint. They run in Node and don't
// need a Cloudflare account.
export default defineConfig({
  resolve: {
    alias: {
      // The real module only exists inside workerd. The stub provides the
      // DurableObject base class so the real RateLimiter class loads here.
      "cloudflare:workers": fileURLToPath(new URL("./test/stubs/cloudflare-workers.ts", import.meta.url))
    }
  },
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node"
  }
});
