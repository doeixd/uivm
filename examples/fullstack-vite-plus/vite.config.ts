import { defineConfig } from "vite-plus";
import { uivmVitePlugin } from "@doeixd/uivm/vite";

export default defineConfig({
  plugins: [
    uivmVitePlugin({
      devServer: { entry: "/src/server/dev-entry.ts" },
    }),
  ],
  server: { port: 5179 },
  build: { target: "esnext" },
  fmt: { printWidth: 100, singleQuote: false },
  lint: { options: { typeAware: false } },
  test: { environment: "happy-dom", include: ["test/**/*.test.ts"] },
});
