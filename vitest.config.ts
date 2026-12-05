import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    // The real keychain and browser windows: `npm run test:system`.
    exclude: [...configDefaults.exclude, 'test/system/**'],
    environment: 'node',
  },
});
