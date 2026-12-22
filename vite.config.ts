import { cloudflare } from "@cloudflare/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import agents from "agents/vite";
import { defineConfig } from "vite";

// OFFLINE=1 npm run dev runs everything locally without a Cloudflare login.
// Workers AI calls fail in that mode: chat replies error out, and
// investigations fall back to the rule-based report.
const offline = process.env.OFFLINE === "1";

export default defineConfig({
  plugins: [agents(), react(), cloudflare({ remoteBindings: !offline }), tailwindcss()]
});
