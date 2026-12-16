import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Dev server proxies the Python gateway (python -m avsim.server on :8090).
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      "/api": "http://127.0.0.1:8090",
      "/ws": { target: "ws://127.0.0.1:8090", ws: true },
    },
  },
  build: { outDir: "dist", sourcemap: false, target: "es2022", rollupOptions: { input: { main: "index.html", three: "three.html", lab: "lab.html" } } },
});
