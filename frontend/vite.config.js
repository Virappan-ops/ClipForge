import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, loadEnv } from 'vite';

export default defineConfig(({ mode }) => {
  const directory = fileURLToPath(new URL('../', import.meta.url));
  const api = process.env.VITE_API_BASE_URL || loadEnv(mode, directory, 'VITE_API_BASE_URL').VITE_API_BASE_URL;
  if (mode === 'production') {
    if (!api) throw new Error('VITE_API_BASE_URL is required for a production build');
    const url = new URL(api);
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (url.username || url.password || url.search || url.hash || url.pathname !== '/' ||
      (url.protocol !== 'https:' && !(url.protocol === 'http:' && local && process.env.VERCEL !== '1'))) {
      throw new Error('Production API URL must be an HTTPS origin (local HTTP builds are allowed outside Vercel)');
    }
  }
  return {
  envPrefix: ['VITE_API_BASE_URL', 'VITE_GOOGLE_LOGIN_CLIENT_ID'],
  envDir: fileURLToPath(new URL('../', import.meta.url)),
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  server: { port: 5173, strictPort: true },
  };
});
