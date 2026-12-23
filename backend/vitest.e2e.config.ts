import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      '@modules': '/src/modules',
      '@common': '/src/common',
      '@config': '/src/config',
      '@queues': '/queues'
    }
  },
  test: {
    environment: 'node',
    // As in vitest.config.ts: under vmForks a vi.mock is lost when an earlier file of the same worker loaded the module.
    pool: 'forks',
    include: ['src/**/*.integration.test.ts', 'src/**/*.e2e.test.ts']
  }
});
