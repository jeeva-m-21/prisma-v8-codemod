# Contributing to prisma-v8-codemod

Thank you for helping make Prisma 7 → 8 migrations easier!

## Development Setup

```bash
git clone https://github.com/jeeva-m-21/prisma-v8-codemod.git
cd prisma-v8-codemod
npm install
npm run typecheck
npm test
npm run build
```

## Guidelines

1. **Never guess Prisma 8 syntax:** Verify every new rewrite against the [Prisma 7 → 8 upgrade guide](https://www.prisma.io/docs/orm/coming-from-prisma-orm-7) and add unit tests in `tests/transform.test.ts`.
2. **Fail safe:** If a Prisma 7 pattern cannot be transformed unambiguously without changing semantics, skip it and record a clear `ManualReviewItem` instead of emitting broken code.
3. **Keep PRs focused:** One feature or bug fix per PR, with passing `npm run typecheck`, `npm test`, and `npm run build`.
