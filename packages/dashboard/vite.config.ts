import react from "@vitejs/plugin-react"
import { defineConfig } from "vite"

const serverUrl = process.env.FLOCK_SERVER_URL ?? "http://localhost:2100"

export default defineConfig({
  plugins: [react()],
  server: {
    host: true,
    port: Number(process.env.PORT ?? 2101),
    strictPort: true,
    allowedHosts: true,
    // FLOCK_PUBLIC_URL points at this dev server in `make dev`, so the URLs the Integration
    // guide hands out (/docs, /flock.js, /api) must work here too.
    proxy: { "/api": serverUrl, "^/docs(/|$)": serverUrl, "/flock.js": serverUrl }
  },
  build: { outDir: "dist", emptyOutDir: true }
})
