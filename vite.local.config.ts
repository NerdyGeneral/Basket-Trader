import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';
import { copyFile, mkdir } from 'node:fs/promises';
export default defineConfig({
  root: fileURLToPath(new URL('./local', import.meta.url)),
  publicDir: false,
  plugins: [react(), { name: 'basket-favicon', async closeBundle() {
    const output = fileURLToPath(new URL('./local/web', import.meta.url));
    await mkdir(output, { recursive: true });
    await copyFile(fileURLToPath(new URL('./public/favicon.svg', import.meta.url)), `${output}/favicon.svg`);
  } }],
  resolve: { alias: { '@': fileURLToPath(new URL('.', import.meta.url)) } },
  build: { outDir: 'web', emptyOutDir: true, target: 'es2022' },
});
