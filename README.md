# prisma-v8-codemod

An AST-based TypeScript codemod (powered by `ts-morph`) that migrates Prisma 7 queries (`prisma.<model>.<method>(...)`) to Prisma 8's fluent ORM API (`db.orm.<schema>.<Model>...`), file-by-file or route-by-route.

## Why

Prisma 8 introduces a fluent query builder API (`db.orm.public.User.where(...).all()`). Upgrading a codebase means rewriting queries across routes and services. `prisma-v8-codemod` automates the mechanical rewrites safely using the TypeScript AST and flags non-trivial queries (`$transaction`, `$queryRaw`, spread arguments, unsupported options) in a **Manual Review Needed** report instead of mangling them.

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
| `prisma.user.findMany({ where, select, include, orderBy, take, skip })` | `db.orm.public.User.where(...).select(...).include(...).orderBy(...).take(...).skip(...).all()` |
| `prisma.user.findFirst({ where, ... })` | `db.orm.public.User.where(...).first()` |
| `prisma.user.findUnique({ where, ... })` | `db.orm.public.User.whereUnique(...).first()` |
| `prisma.user.create({ data })` | `db.orm.public.User.create({ data })` |
| `prisma.user.update({ where, data })` | `db.orm.public.User.where(...).update({ data })` |
| `prisma.user.delete({ where })` | `db.orm.public.User.where(...).delete()` |
| `prisma.user.count({ where })` | `db.orm.public.User.where(...).count()` |
| `prisma.user.upsert({ where, create, update })` | `db.orm.public.User.upsert({ conflictOn: ..., create: ..., update: ... })` |

## Safe Skips & Manual Review

Any call that cannot be unambiguously rewritten is left untouched and reported with `file:line:column`:

- Spread or non-literal query option arguments (`findMany({ ...opts })`, `findMany(opts)`)
- Unsupported options (`cursor`, `distinct`, `select` on mutations, etc.)
- Client-level methods (`$transaction`, `$queryRaw`, `$executeRaw`, etc.)
- Unsupported model methods (`createMany`, `updateMany`, `aggregate`, `groupBy`, etc.)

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

## License

MIT
