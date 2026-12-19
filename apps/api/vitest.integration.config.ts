import path from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@micrelay/contracts": path.resolve(
        import.meta.dirname,
        "../../packages/contracts/src/index.ts"
      ),
      "socket.io-client": path.resolve(
        import.meta.dirname,
        "./node_modules/socket.io-client"
      ),
    },
  },
  test: {
    environment: "node",
    include: ["../../tests/integration/**/*.test.ts"],
    globalSetup: ["../../tests/integration/globalSetup.ts"],
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
