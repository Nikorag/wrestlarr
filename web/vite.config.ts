import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
export default defineConfig({
  root, base: './', plugins: [react()],
  build: { outDir: path.resolve(root, '../dist/web'), emptyOutDir: true },
  server: { port: 5173, proxy: { '/api': 'http://localhost:6767', '/ping': 'http://localhost:6767' } },
});
