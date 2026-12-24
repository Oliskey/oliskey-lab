import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  base: '/',
  build: { outDir: 'dist', sourcemap: false },
  server: { port: 4380, proxy: { '/api': 'http://localhost:4381', '/s/': 'http://localhost:4381' } },
});
