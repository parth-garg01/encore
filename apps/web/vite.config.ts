import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const apiPort = process.env.ENCORE_DASHBOARD_API_PORT ?? "17020";
const apiTarget = `http://127.0.0.1:${apiPort}`;

export default defineConfig({
  plugins: [react()],
  build: { outDir: "dist", emptyOutDir: true },
  server: { host: "127.0.0.1", proxy: { "/api": apiTarget } },
  preview: { host: "127.0.0.1", proxy: { "/api": apiTarget } },
});
