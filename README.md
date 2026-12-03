# prisma-v8-codemod

An AST-based TypeScript codemod (powered by `ts-morph`) that migrates Prisma 7 queries (`prisma.<model>.<method>(...)`) to Prisma 8's fluent ORM API (`db.orm.<schema>.<Model>...`), file-by-file or route-by-route.

## Why

Prisma 8 introduces a fluent query builder API (`db.orm.public.User.where(...).all()`). Upgrading a codebase means rewriting queries across routes and services. `prisma-v8-codemod` automates the mechanical rewrites safely using the TypeScript AST and flags non-trivial queries (operator `where` filters, nested `select`/`include`, array `$transaction`, `$queryRaw`, spread arguments) in a **Manual Review Needed** report instead of emitting broken code.

## Requirements

- Node.js `>=20.0.0`

## Quick Start

Preview changes (dry-run by default):

```bash
npx prisma-v8-codemod src/
```

Apply changes in-place to a specific route or directory:

```bash
npx prisma-v8-codemod src/routes/users.ts --write
```

## CLI Options

| Flag | Default | Description |
| --- | --- | --- |
| `--dry` | `true` (unless `--write`) | Print line-by-line diffs without modifying files |
| `--write`, `-w` | `false` | Write transformed files to disk |
| `--client <expr>` | `prisma` | Prisma 7 client identifier or member expression (e.g. `ctx.prisma`) |
| `--orm <expr>` | `db.orm` | Prisma 8 ORM root expression |
| `--schema <name>` | `public` | Default database schema namespace |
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
| `prisma.user.createMany({ data })` | `db.orm.public.User.createAndCount(data)` |
| `prisma.user.update({ where, data })` | `db.orm.public.User.where(...).update(data)` |
| `prisma.user.updateMany({ where, data })` | `db.orm.public.User.where(...).updateAndCount(data)` |
| `prisma.user.delete({ where })` | `db.orm.public.User.where(...).delete()` |
| `prisma.user.deleteMany({ where })` | `db.orm.public.User.where(...).deleteAndCount()` |
| `prisma.user.count({ where })` | `db.orm.public.User.where(...).aggregate((agg) => ({ total: agg.count() })).then((r) => r.total)` |
| `prisma.user.upsert({ where, create, update })` | `db.orm.public.User.upsert({ conflictOn: ..., create, update })` |
| `prisma.user.findMany({ where: { age: { gt: 18 } } })` | `db.orm.public.User.where((u) => u.age.gt(18)).all()` |
| `prisma.user.findMany({ where: { name: { contains: "ali", mode: "insensitive" } } })` | `db.orm.public.User.where((u) => u.name.ilike("%ali%")).all()` |
| `prisma.user.findMany({ orderBy: { email: "asc" }, distinct: ["email"] })` | `db.orm.public.User.orderBy((u) => u.email.asc()).distinctOn((u) => [u.email]).all()` |
| `prisma.$transaction(async (tx) => tx.user.create({ data }))` | `db.transaction(async (tx) => tx.orm.public.User.create(data))` |

> **Note:** `count` is rewritten to `.aggregate((agg) => ({ total: agg.count() })).then((r) => r.total)` so the awaited return type stays a `number`.

## Safe Skips & Manual Review

Any call that cannot be unambiguously rewritten is left untouched and reported with `file:line:column`:

- `where` clauses with `AND`/`OR`/`NOT`, relation filters (`some`/`every`/`none`), dynamic variables (`{ where }`), or dynamic/wildcard `contains`/`startsWith`/`endsWith`
- Nested `select` / `include` filters or multi-key `orderBy` objects
- `distinct` without a matching leading `orderBy`
- Spread or non-literal query option arguments (`findMany({ ...opts })`, `findMany(opts)`)
- Array `$transaction([...])` and raw SQL methods (`$queryRaw`, `$executeRaw`, etc.)
- Unsupported model methods (`aggregate`, `groupBy`, etc.)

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

## Real-World Benchmark

Dry-run results across 7 open-source Prisma TypeScript codebases (excluding lifecycle calls like `prisma.$disconnect()`):

| Repository | Client Flag | Auto-Rewritten | Manual Review | Coverage |
|---|---|---:|---:|---:|
| `prisma/prisma-examples` (`orm/elysia`) | `prisma` | 8 | 0 | 100% |
| `VaibhavArora314/nextjs-starter` | `prisma` | 4 | 0 | 100% |
| `prisma/prisma-examples` (`orm/express`) | `prisma` | 12 | 1 | 92% |
| `prisma/prisma-examples` (`orm/fastify`) | `prisma` | 12 | 1 | 92% |
| `prisma/prisma-examples` (`orm/hapi`) | `prisma` | 11 | 2 | 85% |
| `YounesseElkars/Express-Prisma-TypeScript` | `--client db` | 14 | 4 | 78% |
| `7codeRO/nest-prisma-rest-api-boilerplate` | `--client this.prisma` | 3 | 8 | 27% |
| **Total** | | **64** | **16** | **80%** |

Remaining manual-review items are intentionally conservative: spread `where` objects (`...or`), dynamic `where` variables, nested `select` relations, and `cursor` pagination.

Transformed output is also type-checked in CI (`scripts/verify-prisma8-types.mjs`) against `@prisma/orm-postgres` (`tsc --noEmit`).

## AI Agent Integration

This package ships a [`SKILL.md`](./SKILL.md) file for coding agents to run `prisma-v8-codemod` and resolve `Manual Review Needed` items systematically.

## License

MIT
