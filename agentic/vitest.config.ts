import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const root = dirname(fileURLToPath(import.meta.url));
const p = (...s: string[]) => resolve(root, ...s);

export default defineConfig({
  resolve: {
    alias: {
      '@woohoo/contracts': p('packages/contracts/src/index.ts'),
      '@woohoo/otel': p('packages/otel/src/index.ts'),
      '@woohoo/policy': p('services/policy-service/src/index.ts'),
      '@woohoo/core': p('services/woohoo-core/src/index.ts'),
      '@woohoo/adapter-simulator': p('services/adapter-simulator/src/index.ts'),
      '@woohoo/adapter-masterdb': p('services/adapter-masterdb/src/index.ts'),
      '@woohoo/adapter-enterprise': p('services/adapter-enterprise/src/index.ts'),
      '@woohoo/adapter-honeywell': p('services/adapter-honeywell/src/index.ts'),
      '@woohoo/edge-gateway': p('services/edge-gateway/src/index.ts'),
      '@woohoo/device-gateway': p('services/device-gateway/src/index.ts'),
    },
  },
  test: {
    include: ['**/*.test.ts', '**/*.test.js'],
    exclude: ['node_modules/**', 'dist/**', 'docs/**'],
    environment: 'node',
    testTimeout: 15_000,
    /**
     * The suite runs against the in-process simulator, explicitly.
     *
     * Production defaults to the enterprise API, so without this every test that builds the
     * app would reach for enterprise.heywoohoo.com. Saying so here rather than defaulting to
     * the simulator in app.ts keeps the fake where it belongs — in the test harness — and
     * means a deployment that forgets to configure an adapter fails loudly instead of quietly
     * serving a guest from a simulator.
     */
    env: { WOOHOO_ADAPTER: 'simulator' },
  },
});
