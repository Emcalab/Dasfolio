import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          ADMIN_TOKEN: "test-admin-token-0123456789abcdef0123456789abcdef",
          PIN_PEPPER_SECRET: "test-pin-pepper-secret-0123456789abcdef",
          COOKIE_SIGNING_SECRET: "test-cookie-signing-secret-0123456789abcdef",
        },
      },
    }),
  ],
});
