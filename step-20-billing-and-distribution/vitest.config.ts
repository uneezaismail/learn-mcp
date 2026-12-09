import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import path from "node:path";

// Deterministic offline test embedder + placeholder local Hyperdrive URLs when running Vitest / CI.
process.env.USE_TEST_EMBEDDER ??= "1";
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE ??=
  "postgresql://app_connector:localtest@127.0.0.1:5432/neondb";
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE ??=
  "postgresql://app_connector:localtest@127.0.0.1:5432/stockroom_enterprise";

export default defineConfig({
  plugins: [
    cloudflareTest({
      remoteBindings: false,
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          USE_TEST_EMBEDDER: "1",
          ENVIRONMENT: "test",
        },
      },
    }),
  ],
  resolve: {
    alias: {
      ai: path.resolve(import.meta.dirname, "./src/ai-stub.ts"),
    },
  },
});
