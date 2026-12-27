import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

// 本地开发：后端以 WEB_BASE_URL=http://localhost:5173 启动，
// 浏览器只访问 Vite 开发服务器，/api 由此转发，Cookie 与 Origin 校验保持同源语义。
const apiTarget = process.env.STICKERHUB_API_TARGET || "http://127.0.0.1:8080";

export default defineConfig({
  plugins: [react()],
  base: "/",
  build: {
    outDir: "dist",
    emptyOutDir: true,
    sourcemap: false,
  },
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      "/api": { target: apiTarget, changeOrigin: false },
    },
  },
  test: {
    environment: "jsdom",
    globals: true,
    setupFiles: ["./src/test/setup.ts"],
  },
});
