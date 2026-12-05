import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import 'dotenv/config'

const API_TARGET = `http://localhost:${process.env.PORT ?? 3001}`

export default defineConfig({
  plugins: [react()],
  // Only the app's own pages: without this Vite also scans ide/ and pre-bundles its editor chunks.
  optimizeDeps: { entries: ['index.html', 'code-preview.html', 'code-form-preview.html'] },
  server: {
    port: 5173,
    open: true,
    // Allow Cloudflare quick-tunnel hosts so a Canvas LTI launch can reach the
    // dev server over HTTPS (dev only).
    allowedHosts: ['.trycloudflare.com', '.loca.lt', '.ngrok-free.app'],
    proxy: {
      // The coding workspace and its runner are separate bundles served by the API server.
      '/ide': { target: API_TARGET },
      '/code-runner': { target: API_TARGET },
      '/api': {
        target: API_TARGET,
        changeOrigin: true,
        // SSE: don't buffer
        configure: (proxy) => {
          proxy.on('proxyRes', (proxyRes) => {
            const isSse = proxyRes.headers['content-type']?.includes('text/event-stream')
            if (isSse) {
              proxyRes.headers['cache-control'] = 'no-cache'
              proxyRes.headers['x-accel-buffering'] = 'no'
            }
          })
        },
      },
    },
  },
})
