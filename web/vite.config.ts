import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react()],
  server: { port: 4410, proxy: { "/api": "http://localhost:4600", "/live": { target: "ws://localhost:4600", ws: true } } },
});
