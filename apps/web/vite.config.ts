import { fileURLToPath, URL } from 'node:url'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  server: {
    // Written out, as the short form changes the Host header, which the API compares with the page's origin.
    proxy: {
      '/api': { target: 'http://localhost:8080' },
      '/healthz': { target: 'http://localhost:8080' },
      // Login is a full-page navigation (window.location.href = "/auth/login"),
      // so it must reach the API's OIDC routes too, not just fetch() calls.
      '/auth': { target: 'http://localhost:8080' },
    },
  },
})
