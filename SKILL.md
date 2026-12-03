---
name: prisma-v8-codemod
description: Migrate a TypeScript/JavaScript codebase from Prisma 7 to Prisma 8's fluent ORM API using prisma-v8-codemod and resolve flagged manual-review items.
---

# Migrating Prisma 7 → Prisma 8 with `prisma-v8-codemod`

Use this workflow when upgrading a project from Prisma ORM 7 (`prisma.<model>.<method>(...)`) to Prisma ORM 8 (`db.orm.<schema>.<Model>...`).

## 1. Run a Dry-Run First

Inspect what will be rewritten and which queries need manual migration:

```bash
npx prisma-v8-codemod@latest src/ --dry
```

If the codebase uses a custom client expression, ORM root, or schema namespace, pass flags:

```bash
npx prisma-v8-codemod@latest src/ --client ctx.prisma --orm db.orm --schema public --prisma-schema prisma/schema.prisma --dry
```

## 2. Apply Safe Mechanical Rewrites

Run with `--write` (route-by-route or across `src/`):

```bash
npx prisma-v8-codemod@latest src/ --write
```

## 3. Resolve `Manual Review Needed` Items

`prisma-v8-codemod` intentionally skips non-trivial queries so it never emits broken code. Work through each `file:line:column` item printed under `=== Manual Review Needed ===`:

1. **`where` filter operators** (e.g. `{ age: { gt: 18 } }`, `AND` / `OR` / `NOT`):
   - Rewrite using Prisma 8 callback predicates:
     ```ts
     // Before
     prisma.user.findMany({ where: { age: { gt: 18 } } })
     // After
     db.orm.public.User.where((u) => u.age.gt(18)).all()
     ```
2. **Nested `select` / `include` filters or multi-key `orderBy`**:
   - Convert nested relation selections/filters and multi-column `orderBy` arrays to Prisma 8's fluent callbacks.
3. **Array `$transaction([...])`**:
   - Rewrite to callback transactions:
     ```ts
     await db.transaction(async (tx) => {
       await tx.orm.public.User.create({ ... });
     });
     ```
4. **Raw SQL (`$queryRaw`, `$executeRaw`)**:
   - Migrate to Prisma 8 SQL/typed-query helpers per the Prisma 8 upgrade guide.
5. **Return-shape changes to verify with `tsc`**:
   - `count(...)` is rewritten to `.aggregate((agg) => ({ total: agg.count() }))`, which returns `{ total: number }` instead of `number`. Update callers to read `.total`.

## 4. Verify with TypeScript

Run the project's typechecker and test suite after resolving manual items:

```bash
npx tsc --noEmit
```
