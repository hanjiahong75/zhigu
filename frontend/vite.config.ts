import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5174,
    host: "0.0.0.0",
    allowedHosts: true,
    proxy: {
      "/api/chat/stream": {
        target: "http://127.0.0.1:8000",
        changeOrigin: true,
        // A tool or verification round may be silent for longer than 30 seconds.
        timeout: 0,
      },
      "/api": {
        target: "http://127.0.0.1:8000",
        changeOrigin: true,
        timeout: 30000,
      },
    },
  },
});
