import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // #1008 — `src/**` was missing, so src/lib/membership.test.ts had NEVER
    // run. That is the #985 membership/Admin refusal suite: 10 tests asserting
    // that a non-member, a Suspended member and a bare `email` claim are all
    // refused. Type-checking it (this PR) without running it would have been
    // the worse outcome — a suite that looks covered twice over and executes
    // zero times.
    include: [
      'tests/unit/**/*.test.ts',
      'tests/unit/**/*.test.tsx',
      'src/**/*.test.ts',
      'src/**/*.test.tsx',
    ],
    environment: 'node',
    globals: false,
    // next-auth imports `next/server` without an extension, which Node's ESM
    // resolver rejects; let Vite resolve it (#1626 middleware tests).
    server: { deps: { inline: ['next-auth'] } },
  },
  resolve: {
    alias: {
      '@': new URL('./src/', import.meta.url).pathname,
    },
  },
})
