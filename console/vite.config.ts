import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// The gateway serves the built console at /console/, so assets must be rooted there.
// `npm run console:dev` runs Vite on :5173 and proxies the admin API to a gateway on :8080.
export default defineConfig({
  base: '/console/',
  plugins: [react()],
  server: { port: 5173, proxy: { '/admin': 'http://localhost:8080' } },
});
