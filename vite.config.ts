import { defineConfig } from 'vitest/config';

export default defineConfig({
  build: { target: 'es2022', modulePreload: { polyfill: false }, assetsInlineLimit: 0 },
  worker: { format: 'es' },
  test: { include: ['test/**/*.test.ts'] },
});
