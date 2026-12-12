/// <reference types="vitest" />
import { defineConfig } from 'vite';
import path from 'path';

export default defineConfig({
  test: {
    globals: true,
    environment: 'jsdom',
    setupFiles: ['./src/test/setup.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
    },
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
      '@contract/ads-launcher': path.resolve(__dirname, './backend/src/ads-launcher/contract.ts'),
      '@contract/ecom-metrics': path.resolve(__dirname, './backend/src/lib/ecom-metrics.ts'),
    },
    dedupe: ['zod'],
  },
}); 