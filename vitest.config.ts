import { fileURLToPath } from "node:url"
import { defineConfig } from "vitest/config"

export default defineConfig({
  test: { include: ["packages/*/test/**/*.test.ts"], environment: "node" },
  // From source, as tsconfig.json resolves it, so tests need no build first.
  resolve: {
    alias: [
      ["ac-ai-line", "ac-ai-line/src/index.ts"],
      ["ac-cardata/core", "ac-cardata/src/core.ts"],
      ["ac-cardata", "ac-cardata/src/index.ts"],
    ].map(([name, file]) => ({
      find: new RegExp(`^${name}$`),
      replacement: fileURLToPath(new URL(`./packages/${file}`, import.meta.url)),
    })),
  },
})
