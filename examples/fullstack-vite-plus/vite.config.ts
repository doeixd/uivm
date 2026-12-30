import { defineConfig } from "vite-plus";
import { uivmVitePlugin } from "@doeixd/uivm/vite";

const isStaticDemo = process.env.VITE_STATIC_DEMO === "true";

export default defineConfig({
  plugins: [
    uivmVitePlugin({
      devServer: { entry: "/src/server/dev-entry.ts" },
      ...(isStaticDemo ? { diagnostics: { UIVM103: "off" } } : {}),
    }),
  ],
  server: { port: 5179 },
  build: { target: "esnext" },
  fmt: { printWidth: 100, singleQuote: false },
  lint: { options: { typeAware: false } },
  test: { environment: "happy-dom", include: ["test/**/*.test.ts"] },
});
