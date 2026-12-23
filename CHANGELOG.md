# Changelog

All notable changes to `prisma-v8-codemod` are documented in this file.

## [0.3.7] - 2026-12-23

### Added
- Flag rewritten `$transaction` blocks containing multiple writes including an unwrapped single-row `update`/`delete` in default mode, warning of silent partial commits and recommending `--or-throw` (from [prisma/orm#31363](https://github.com/prisma/orm/discussions/31363#discussioncomment-20467460)).
- Detect `['P2025', ...].includes(err?.code)` legacy error checks as well as `PrismaClientInitializationError` and `PrismaClientRustPanicError`.
- Added `-v` / `--version` CLI flag.

### Fixed
- Preserve leading string-literal directives (e.g. `'use client'`, `'use server'`) when inserting the `--or-throw` helper into files without imports.
- Detect top-level `NotFoundError` collisions alongside `orThrow` under `--or-throw`, and check for the generated helper via AST rather than raw text matching.
- Enforce `whereUnique` strictness checks on `upsert` (shared with `findUnique`/`findUniqueOrThrow`) and flag conditional expressions with null/undefined branches (`cond ? id : null`).
- Strip `//` and `/* ... */` comments before matching `model` blocks in `parsePrismaSchema`.
- Trim common prefix/suffix lines and bound memory in the CLI LCS dry-run diff for very large files.

## [0.3.6] - 2026-12-06

### Added
- Scan and flag legacy Prisma 7 error handling (`e.code === "P20xx"`, `switch (e.code)` cases, `instanceof PrismaClientKnownRequestError` / `PrismaClientValidationError` / `PrismaClientUnknownRequestError`, and their imports from `@prisma/client` or `@prisma/client/runtime/*`) per Prisma ADR 305, even in files with no rewritten queries.
- Flag `try` blocks wrapping multiple rewritten writes when their `catch` inspects legacy Prisma 7 errors.
- Added opt-in `--or-throw` CLI flag and `TransformOptions.orThrow` option to wrap rewritten single-row `update`/`delete` (or `updateFirst`/`deleteFirst`) calls with an inserted `orThrow()` / `NotFoundError` helper while preserving default mode output unchanged.
- Documented Prisma 8 error handling and `--or-throw` in `README.md`, informed by community feedback in [prisma/orm#31363](https://github.com/prisma/orm/discussions/31363).

## [0.3.5] - 2026-12-04

### Added
- Added `--target <rc.28|8.0.1-dev>` CLI and `TransformOptions.target` support so `8.0.1-dev` targets emit `.updateFirst()` and `.deleteFirst()` instead of `.update()` and `.delete()`.
- Flag nullable/undefined `where` values (`null`, `undefined`, `?? undefined`, `|| undefined`) on `findUnique` and `findUniqueOrThrow` (`ORM.ARGUMENT_INVALID` protection).
- Documented `updateFirst`/`deleteFirst` and `whereUnique` strictness in `README.md`.

## [0.3.4] - 2026-12-04

### Fixed
- Preserve `{ count: number }` return shape for `createMany`, `updateMany`, and `deleteMany` via `.then((count) => ({ count }))`.
- Flag `updateMany` and `deleteMany` without a non-empty `where` clause (Prisma 8 `updateAndCount()`/`deleteAndCount()` require `.where()`).
- Flag nested relation writes (`create`, `connect`, etc.) and atomic numeric operators (`increment`, `decrement`, etc.) inside mutation `data` payloads.
- Flag `findUnique` / `findUniqueOrThrow` with multiple `where` fields (extra non-unique filters are not supported by `whereUnique()`).
- Split relation fields out of `select` into `.include(...)` when `schema.prisma` is loaded.
- Prevent `$transaction` callback parameters named `prisma` from being rewritten as outer `db.orm` queries.
- Flag optional chaining (`prisma?.user...`), negative `skip` values, and tagged-template raw SQL (`tx.$executeRaw\`...\``) inside transactions.

## [0.3.3] - 2026-12-04

### Added
- Log a `P2025` behavior warning in the **Manual Review Needed** report for every rewritten `update()` and `delete()` call (since Prisma 8 returns `null` instead of throwing `P2025`).
- Documented the `P2025` null-return behavior change and Prisma `8.0.0-rc.28` verification in `README.md`.
- Pinned CI's `prisma8-typecheck` job to `@prisma/orm-postgres@8.0.0-rc.28`.

## [0.3.2] - 2026-12-04

### Fixed
- Avoid callback parameter shadowing when a user variable matches the model initial (e.g. `u` for `User` falls back to `_u`, `row`, etc.).
- Skip and flag destructured `$transaction` callback parameters (e.g. `async ({ user }) => ...`).
- Roll back the entire `$transaction` if any inner query requires manual review so transactions are never half-migrated.
- Flag queries containing inline comments inside options instead of stripping comments.
- Flag negative `take` values instead of emitting invalid `.limit(-N)`.
- Print a clean one-line error for missing CLI paths instead of a stack trace.

### Added
- `--fail-on-review` CLI flag (exits with code `1` when manual review items remain).
- Terminal dry-run GIF (`docs/demo.gif`), linked benchmark repos, and Prettier tip in `README.md`.
- Bug report issue template (`.github/ISSUE_TEMPLATE/bug-report.md`) and automated GitHub Release creation in `release.yml`.

## [0.3.1] - 2026-12-04

### Added
- Support safe primitive conversion calls (`Number(...)`, `String(...)`, `Boolean(...)`, `parseInt(...)`, `parseFloat(...)`) inside `where` clauses.
- Support `select` and `include` projection chains on `create`, `update`, and `delete` mutations.
- Added `scripts/verify-prisma8-types.mjs` and a `prisma8-typecheck` CI job verifying transformed output against `@prisma/orm-postgres` with `tsc --noEmit`.
- Added 7-repo real-world benchmark table to `README.md` (64/80 queries auto-rewritten, 80% coverage).

## [0.3.0] - 2026-12-03

### Added
- Support `where` comparison, array, and string pattern operators (`gt`, `gte`, `lt`, `lte`, `not`, `in`, `notIn`, `contains`, `startsWith`, `endsWith`, `mode: "insensitive"`) via callback syntax.
- Preserve `number` return type for `count()` via `.aggregate((agg) => ({ total: agg.count() })).then((r) => r.total)`.
- Skip array `$transaction([...])` and flag non-literal/spread `where` variables safely for manual review.
- Added `CONTRIBUTING.md`, `SECURITY.md`, and `.github/ISSUE_TEMPLATE/unsupported-query.md`.

## [0.2.1] - 2026-12-03

### Fixed
- Align `findMany`, `findUnique`, `createMany`, `updateMany`, `deleteMany`, `distinctOn`, and `$transaction` mappings with Prisma 8 ORM APIs.
- Ship `SKILL.md` in the published npm package.

## [0.2.0] - 2026-12-03

### Added
- Initial AST-based Prisma 7 to Prisma 8 codemod CLI (`prisma-v8-codemod`) and programmatic API (`transformSource`, `parsePrismaSchema`).
