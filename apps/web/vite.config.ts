import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react()],
  // Everything is a separate file: the content security policy forbids inline code.
  build: { assetsInlineLimit: 0, modulePreload: { polyfill: false } },
});
