import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import path from "node:path";

// Allow Miniflare / @cloudflare/vitest-plugin to start cleanly without real Hyperdrive DB credentials.
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE ??=
  "postgresql://app_connector:localtest@127.0.0.1:5432/neondb";
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE ??=
  "postgresql://app_connector:localtest@127.0.0.1:5432/enterprise";

export default defineConfig({
  plugins: [
    cloudflareTest({
      remoteBindings: false,
      wrangler: { configPath: "./wrangler.jsonc" },
    }),
  ],
  resolve: {
    alias: {
      ai: path.resolve(import.meta.dirname, "./src/ai-stub.ts"),
    },
  },
});
