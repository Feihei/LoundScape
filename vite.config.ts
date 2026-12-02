import { defineConfig } from 'vitest/config';

export default defineConfig({
  // GitHub Pages serves a repository site from `/<repo>/`, not from the domain
  // root, so every emitted asset URL has to be relative to that prefix.
  // Without this the build writes `/assets/...`, which 404s on Pages and shows
  // as a blank page (the app shell loads, its CSS and JS do not).
  //
  // An env override keeps local `npm run build` + `npx http-server dist`
  // working from the root: BASE_PATH=/ npm run build.
  base: process.env.BASE_PATH ?? '/LoundScape/',
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
  },
});
