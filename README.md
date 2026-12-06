# prisma-v8-codemod

[![npm version](https://img.shields.io/npm/v/prisma-v8-codemod.svg)](https://www.npmjs.com/package/prisma-v8-codemod)
[![CI](https://github.com/jeeva-m-21/prisma-v8-codemod/actions/workflows/ci.yml/badge.svg)](https://github.com/jeeva-m-21/prisma-v8-codemod/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20.0.0-brightgreen.svg)](https://nodejs.org/)

An AST-based TypeScript codemod (powered by [`ts-morph`](https://ts-morph.com/)) that migrates Prisma 7 queries (`prisma.<model>.<method>(...)`) to Prisma 8's fluent ORM API (`db.orm.<schema>.<Model>...`), file-by-file or route-by-route.

> **Beta:** Targets Prisma 8 RC (`rc.28`, or `--target 8.0.1-dev` for post-`rc.28` builds). Always review the dry-run diff before using `--write`.

![prisma-v8-codemod dry-run demo](./docs/demo.gif)

```ts
// Before (Prisma 7)
const users = await prisma.user.findMany({
  where: { active: true, age: { gt: 18 } },
  select: { id: true, email: true },
  orderBy: { createdAt: 'desc' },
  take: 10,
});

// After (Prisma 8)
const users = await db.orm.public.User
  .where({ active: true })
  .where((u) => u.age.gt(18))
  .select('id', 'email')
  .orderBy((u) => u.createdAt.desc())
  .limit(10)
  .all();
```

## Why `prisma-v8-codemod`?

Prisma 8 replaces the Prisma 7 client API with a fluent query builder (`db.orm.public.User.where(...).all()`). Manually rewriting queries across dozens of routes and services is tedious and error-prone.

- **Dry-run by default:** Inspect line-by-line diffs before touching a single file.
- **Safe over clever:** Queries that cannot be unambiguously rewritten (dynamic `where` objects, `AND`/`OR`/`NOT`, nested `select` relations, array `$transaction`) are left untouched and listed with `file:line:column` under **Manual Review Needed**.
- **Schema-aware:** Reads `prisma/schema.prisma` automatically for exact model casing and `@@schema("...")` namespaces.
- **Type-checked against Prisma 8:** Transformed output is verified in CI against `@prisma/orm-postgres@8.0.0-rc.28` via `tsc --noEmit` (verified against Prisma `8.0.0-rc.28`).
- **80% real-world coverage:** 64 of 80 queries auto-rewritten across 7 open-source TypeScript codebases.

## Requirements

- Node.js `>=20.0.0`

## Quick Start

Preview diffs without modifying files (dry-run is the default):

```bash
npx prisma-v8-codemod src/
```

Apply transformations in-place to a single route or directory:

```bash
npx prisma-v8-codemod src/routes/users.ts --write
```

> **Tip:** Run Prettier (or your formatter) after `--write` to format chained queries across multiple lines.

Custom client expression and schema namespace:

```bash
npx prisma-v8-codemod src/ --client this.prisma --orm db.orm --schema app --write
```

## CLI Options

| Flag | Default | Description |
| --- | --- | --- |
| `--dry` | `true` (unless `--write`) | Print line-by-line diffs without modifying files |
| `--write`, `-w` | `false` | Write transformed files to disk |
| `--fail-on-review` | `false` | Exit with code `1` if any queries require manual review |
| `--or-throw` | `false` | Wrap single-row `update`/`delete` calls with an inserted `orThrow()` helper that throws `NotFoundError` on `null` |
| `--client <expr>` | `prisma` | Prisma 7 client identifier or member expression (e.g. `ctx.prisma`) |
| `--orm <expr>` | `db.orm` | Prisma 8 ORM root expression |
| `--schema <name>` | `public` | Default database schema namespace |
| `--target <version>` | `rc.28` | Target Prisma 8 API: `rc.28` (`.update`/`.delete`) or `8.0.1-dev` (`.updateFirst`/`.deleteFirst`) |
| `--prisma-schema <path>` | `prisma/schema.prisma` (if present) | Path to `schema.prisma` for exact model names and `@@schema("...")` namespaces |
| `-h`, `--help` | | Show help |

## Supported Transformations

| Prisma 7 | Prisma 8 |
| --- | --- |
| `prisma.user.findMany({ where, select: { id: true }, include: { posts: true }, orderBy: { createdAt: "desc" }, take: 10, skip: 20 })` | `db.orm.public.User.where(...).select("id").include("posts").orderBy((u) => u.createdAt.desc()).limit(10).offset(20).all()` |
| `prisma.user.findFirst({ where })` | `db.orm.public.User.where(...).first()` |
| `prisma.user.findFirstOrThrow({ where })` | `db.orm.public.User.where(...).firstOrThrow()` |
| `prisma.user.findUnique({ where })` | `db.orm.public.User.whereUnique(...).first()` |
| `prisma.user.findUniqueOrThrow({ where })` | `db.orm.public.User.whereUnique(...).firstOrThrow()` |
| `prisma.user.create({ data })` | `db.orm.public.User.create(data)` |
| `prisma.user.createMany({ data })` | `db.orm.public.User.createAndCount(data).then((count) => ({ count }))` |
| `prisma.user.update({ where, data })` | `db.orm.public.User.where(...).update(data)` *(or `.updateFirst(data)` with `--target 8.0.1-dev`)* |
| `prisma.user.updateMany({ where, data })` | `db.orm.public.User.where(...).updateAndCount(data).then((count) => ({ count }))` |
| `prisma.user.delete({ where })` | `db.orm.public.User.where(...).delete()` *(or `.deleteFirst()` with `--target 8.0.1-dev`)* |
| `prisma.user.deleteMany({ where })` | `db.orm.public.User.where(...).deleteAndCount().then((count) => ({ count }))` |
| `prisma.user.count({ where })` | `db.orm.public.User.where(...).aggregate((agg) => ({ total: agg.count() })).then((r) => r.total)` |
| `prisma.user.upsert({ where, create, update })` | `db.orm.public.User.upsert({ conflictOn: ..., create, update })` |
| `prisma.user.findMany({ where: { age: { gt: 18 } } })` | `db.orm.public.User.where((u) => u.age.gt(18)).all()` |
| `prisma.user.findMany({ where: { name: { contains: "ali", mode: "insensitive" } } })` | `db.orm.public.User.where((u) => u.name.ilike("%ali%")).all()` |
| `prisma.user.findMany({ orderBy: { email: "asc" }, distinct: ["email"] })` | `db.orm.public.User.orderBy((u) => u.email.asc()).distinctOn((u) => [u.email]).all()` |
| `prisma.$transaction(async (tx) => tx.user.create({ data }))` | `db.transaction(async (tx) => tx.orm.public.User.create(data))` |

> **Note:** `count` is rewritten to `.aggregate((agg) => ({ total: agg.count() })).then((r) => r.total)` so the awaited return type stays a `number`.

## Behavior Changes to Know About

- **`update()` / `updateFirst()` and `delete()` / `deleteFirst()` return `null` instead of throwing `P2025`:** In Prisma 7, `update({ where, data })` and `delete({ where })` throw a `P2025` error if no matching row exists. In Prisma 8 (`rc.28`: `.update()` / `.delete()`, `>= 8.0.1-dev`: `.updateFirst()` / `.deleteFirst()`), they return `null` instead. `prisma-v8-codemod` rewrites these calls and logs a `P2025` warning in the **Manual Review Needed** report so you can double-check `try`/`catch` blocks or null handling.
- **`whereUnique()` runtime strictness (`ORM.ARGUMENT_INVALID`):** In Prisma 8, `.whereUnique(...)` validates its argument at runtime and throws `ORM.ARGUMENT_INVALID` if any key field is `null`/`undefined` or only a partial composite unique key is passed. `prisma-v8-codemod` flags explicit `null`/`undefined` fallbacks and multi-field `where` objects on `findUnique`/`findUniqueOrThrow` for manual review.

## Error handling in Prisma 8

Prisma's **ADR 305** replaces Prisma 7's numbered error codes (`P2002`, `P2025`, ...) and `PrismaClientKnownRequestError` / `PrismaClientValidationError` / `PrismaClientUnknownRequestError` classes with structured error envelopes and dotted codes. Prisma 8 also has no `updateOrThrow` or `deleteOrThrow` methods — single-row updates and deletes return `Row | null`.

`prisma-v8-codemod` never synthesizes fake `P2025` or `PrismaClientKnownRequestError` objects, because doing so would silently mask real runtime differences. Instead:

- **Automatic legacy error scan:** Every `.code === "P20xx"` check, `switch (e.code)` case, `instanceof PrismaClient*Error` check, and `@prisma/client` error class import is flagged in **Manual Review Needed** (even in files with no rewritten queries).
- **Opt-in `--or-throw` helper:** Passing `--or-throw` wraps each rewritten single-row `update`/`delete` (or `updateFirst`/`deleteFirst`) in `orThrow(...)` and inserts this helper once per modified file:

```ts
class NotFoundError extends Error {}
async function orThrow<T>(result: Promise<T | null>, message = "Record not found"): Promise<T> {
  const row = await result;
  if (row === null) throw new NotFoundError(message);
  return row;
}
```

If a file already defines a different top-level `orThrow`, the codemod skips wrapping in that file and flags the conflict for manual review.

## Safe Skips & Manual Review

Any call that cannot be unambiguously rewritten is left untouched and reported with `file:line:column`:

- `where` clauses with `AND`/`OR`/`NOT`, relation filters (`some`/`every`/`none`), dynamic variables (`{ where }`), or dynamic/wildcard `contains`/`startsWith`/`endsWith`
- Nested `select` / `include` filters or multi-key `orderBy` objects
- `distinct` without a matching leading `orderBy`
- Spread or non-literal query option arguments (`findMany({ ...opts })`, `findMany(opts)`)
- Array `$transaction([...])` and raw SQL methods (`$queryRaw`, `$executeRaw`, etc.)
- Unsupported model methods (`aggregate`, `groupBy`, etc.)
- Legacy Prisma 7 error handling (`P20xx` `.code` checks, `instanceof PrismaClient*Error`, and error class imports)
- `try` blocks wrapping multiple rewritten writes whose `catch` inspects legacy Prisma 7 errors (the writes are still rewritten, and the `catch` is flagged because the codemod cannot tell which write the not-found branch was meant for)

## Real-World Benchmark

Dry-run results across 7 open-source Prisma TypeScript codebases (excluding lifecycle calls like `prisma.$disconnect()`):

| Repository | Client Flag | Auto-Rewritten | Manual Review | Coverage |
|---|---|---:|---:|---:|
| [`prisma/prisma-examples` (`orm/elysia`)](https://github.com/prisma/prisma-examples/tree/main/orm/elysia) | `prisma` | 8 | 0 | 100% |
| [`VaibhavArora314/nextjs-starter`](https://github.com/VaibhavArora314/nextjs-starter) | `prisma` | 4 | 0 | 100% |
| [`prisma/prisma-examples` (`orm/express`)](https://github.com/prisma/prisma-examples/tree/main/orm/express) | `prisma` | 12 | 1 | 92% |
| [`prisma/prisma-examples` (`orm/fastify`)](https://github.com/prisma/prisma-examples/tree/main/orm/fastify) | `prisma` | 12 | 1 | 92% |
| [`prisma/prisma-examples` (`orm/hapi`)](https://github.com/prisma/prisma-examples/tree/main/orm/hapi) | `prisma` | 11 | 2 | 85% |
| [`YounesseElkars/Express-Prisma-TypeScript`](https://github.com/YounesseElkars/Express-Prisma-TypeScript) | `--client db` | 14 | 4 | 78% |
| [`7codeRO/nest-prisma-rest-api-boilerplate`](https://github.com/7codeRO/nest-prisma-rest-api-boilerplate) | `--client this.prisma` | 3 | 8 | 27% |
| **Total** | | **64** | **16** | **80%** |

Remaining manual-review items are intentionally conservative: spread `where` objects (`...or`), dynamic `where` variables, nested `select` relations, and `cursor` pagination.

Transformed output is also type-checked in CI ([`scripts/verify-prisma8-types.mjs`](./scripts/verify-prisma8-types.mjs)) against `@prisma/orm-postgres` (`tsc --noEmit`).

## Programmatic API

```ts
import { transformSource, parsePrismaSchema } from 'prisma-v8-codemod';

const models = parsePrismaSchema(schemaText);
const result = transformSource(sourceCode, {
  clientName: 'prisma',
  ormName: 'db.orm',
  schemaName: 'public',
  models,
});

console.log(result.code);
console.log(result.manualReview);
```

## AI Agent Integration

This package ships a [`SKILL.md`](./SKILL.md) file for coding agents to run `prisma-v8-codemod` and resolve `Manual Review Needed` items systematically.

## Contributing

Contributions are welcome! Please read [CONTRIBUTING.md](./CONTRIBUTING.md) before opening a pull request, and check [SECURITY.md](./SECURITY.md) for reporting security issues.

## License

[MIT](./LICENSE)
