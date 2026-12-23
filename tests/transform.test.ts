import vm from 'node:vm';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { parsePrismaSchema, transformSource } from '../src/index.js';

describe('transformSource', () => {
  it('transforms findMany with no arguments', () => {
    const res = transformSource(`const users = await prisma.user.findMany();`);
    expect(res.changed).toBe(true);
    expect(res.transformedCount).toBe(1);
    expect(res.code).toBe(`const users = await db.orm.public.User.all();`);
    expect(res.manualReview).toEqual([]);
  });

  it('transforms findMany with chained options matching Prisma 8 API', () => {
    const input = `
      const users = await prisma.user.findMany({
        take: 10,
        where: { role: "admin" },
        orderBy: { createdAt: "desc" },
        skip: 20,
        select: { id: true, email: true },
        include: { posts: true },
      });
    `;
    const res = transformSource(input);
    expect(res.changed).toBe(true);
    expect(res.code).toContain(
      `db.orm.public.User.where({ role: "admin" }).select("id", "email").include("posts").orderBy((u) => u.createdAt.desc()).limit(10).offset(20).all()`,
    );
  });

  it('transforms findFirst, findFirstOrThrow, findUnique, and findUniqueOrThrow', () => {
    const input = [
      `const a = await prisma.user.findFirst({ where: { role: "member" }, take: 1 });`,
      `const b = await prisma.user.findFirstOrThrow({ where: { active: true } });`,
      `const c = await prisma.user.findUnique({ where: { id: userId }, select: { id: true } });`,
      `const d = await prisma.user.findUniqueOrThrow({ where: { email } });`,
    ].join('\n');

    const res = transformSource(input);
    expect(res.changed).toBe(true);
    expect(res.transformedCount).toBe(4);
    expect(res.manualReview).toEqual([]);
    expect(res.code).toBe(
      [
        `const a = await db.orm.public.User.where({ role: "member" }).limit(1).first();`,
        `const b = await db.orm.public.User.where({ active: true }).firstOrThrow();`,
        `const c = await db.orm.public.User.whereUnique({ id: userId }).select("id").first();`,
        `const d = await db.orm.public.User.whereUnique({ email }).firstOrThrow();`,
      ].join('\n'),
    );
  });

  it('transforms create, createMany, update, updateMany, delete, deleteMany, count, and upsert', () => {
    const input = [
      `await prisma.user.create({ data: { name: "Ada" } });`,
      `await prisma.user.create({ data });`,
      `await prisma.user.createMany({ data: [{ name: "Ada" }] });`,
      `await prisma.user.update({ where: { id: 1 }, data: { name: "Grace" } });`,
      `await prisma.user.updateMany({ where: { active: false }, data: { archived: true } });`,
      `await prisma.user.delete({ where: { id: 1 } });`,
      `await prisma.user.deleteMany({ where: { archived: true } });`,
      `await prisma.user.count();`,
      `await prisma.user.count({ where: { active: true } });`,
      `await prisma.user.upsert({ where: { email }, create: { email }, update: { name: "Ada" } });`,
    ].join('\n');

    const res = transformSource(input);
    expect(res.changed).toBe(true);
    expect(res.transformedCount).toBe(10);
    expect(res.manualReview.filter((m) => m.kind !== 'note')).toEqual([]);
    expect(res.manualReview.filter((m) => m.kind === 'note')).toHaveLength(2);
    expect(res.code).toBe(
      [
        `await db.orm.public.User.create({ name: "Ada" });`,
        `await db.orm.public.User.create(data);`,
        `await db.orm.public.User.createAndCount([{ name: "Ada" }]).then((count) => ({ count }));`,
        `await db.orm.public.User.where({ id: 1 }).update({ name: "Grace" });`,
        `await db.orm.public.User.where({ active: false }).updateAndCount({ archived: true }).then((count) => ({ count }));`,
        `await db.orm.public.User.where({ id: 1 }).delete();`,
        `await db.orm.public.User.where({ archived: true }).deleteAndCount().then((count) => ({ count }));`,
        `await db.orm.public.User.aggregate((agg) => ({ total: agg.count() })).then((r) => r.total);`,
        `await db.orm.public.User.where({ active: true }).aggregate((agg) => ({ total: agg.count() })).then((r) => r.total);`,
        `await db.orm.public.User.upsert({ conflictOn: { email }, create: { email }, update: { name: "Ada" } });`,
      ].join('\n'),
    );
  });

  it('transforms distinct when paired with matching leading orderBy', () => {
    const res = transformSource(
      `await prisma.user.findMany({ orderBy: { email: "asc" }, distinct: ["email"] });`,
    );
    expect(res.changed).toBe(true);
    expect(res.code).toBe(
      `await db.orm.public.User.orderBy((u) => u.email.asc()).distinctOn((u) => [u.email]).all();`,
    );
  });

  it('transforms callback $transaction and rewrites tx queries via tx.orm', () => {
    const input = `
      const result = await prisma.$transaction(async (tx) => {
        const user = await tx.user.create({ data: { name: "Jane" } });
        await tx.post.update({ where: { id: 1 }, data: { authorId: user.id } });
        return user;
      });
    `;
    const res = transformSource(input);
    expect(res.changed).toBe(true);
    expect(res.transformedCount).toBe(3);
    const reviewItems = res.manualReview.filter((m) => m.kind !== 'note');
    expect(reviewItems).toHaveLength(1);
    expect(reviewItems[0]?.reason).toContain('silently commit');
    expect(res.manualReview.filter((m) => m.kind === 'note')).toHaveLength(1);
    expect(res.code).toContain(`await db.transaction(async (tx) => {`);
    expect(res.code).toContain(`await tx.orm.public.User.create({ name: "Jane" });`);
    expect(res.code).toContain(`await tx.orm.public.Post.where({ id: 1 }).update({ authorId: user.id });`);
  });

  it('supports custom client, orm, and schema names', () => {
    const res = transformSource(
      `const rows = await ctx.prisma.blogPost.findMany({ where: { published: true } });`,
      {
        clientName: 'ctx.prisma',
        ormName: 'orm',
        schemaName: 'app',
      },
    );
    expect(res.code).toBe(
      `const rows = await orm.app.BlogPost.where({ published: true }).all();`,
    );
  });

  it('uses schema.prisma model names and @@schema namespaces', () => {
    const models = parsePrismaSchema(`
      model OAuthToken {
        id String @id
        @@schema("auth")
      }

      model User {
        id String @id
      }
    `);

    const res = transformSource(
      `
        await prisma.oAuthToken.delete({ where: { id: "1" } });
        await prisma.user.findMany();
      `,
      { models },
    );

    expect(res.code).toContain(`db.orm.auth.OAuthToken.where({ id: "1" }).delete();`);
    expect(res.code).toContain(`db.orm.public.User.all();`);
  });

  it('transforms where comparison, array, and string pattern operators into callbacks', () => {
    const input = [
      `await prisma.user.findMany({ where: { age: { gt: 18 } } });`,
      `await prisma.user.findMany({ where: { role: "admin", age: { gte: 21, lte: 65 } } });`,
      `await prisma.user.findMany({ where: { email: { in: ["a@b.com", "c@d.com"] } } });`,
      `await prisma.user.findMany({ where: { name: { contains: "ali" } } });`,
      `await prisma.user.findMany({ where: { name: { startsWith: "Ali", mode: "insensitive" } } });`,
      `await prisma.user.count({ where: { email: { endsWith: "@prisma.io" } } });`,
    ].join('\n');

    const res = transformSource(input);
    expect(res.changed).toBe(true);
    expect(res.transformedCount).toBe(6);
    expect(res.manualReview).toEqual([]);
    expect(res.code).toBe(
      [
        `await db.orm.public.User.where((u) => u.age.gt(18)).all();`,
        `await db.orm.public.User.where({ role: "admin" }).where((u) => u.age.gte(21)).where((u) => u.age.lte(65)).all();`,
        `await db.orm.public.User.where((u) => u.email.in(["a@b.com", "c@d.com"])).all();`,
        `await db.orm.public.User.where((u) => u.name.like("%ali%")).all();`,
        `await db.orm.public.User.where((u) => u.name.ilike("Ali%")).all();`,
        `await db.orm.public.User.where((u) => u.email.like("%@prisma.io")).aggregate((agg) => ({ total: agg.count() })).then((r) => r.total);`,
      ].join('\n'),
    );
  });

  it('skips unsafe or unsupported calls and records manualReview items', () => {
    const input = [
      `await prisma.user.findMany({ ...opts });`,
      `await prisma.user.findMany(queryOpts);`,
      `await prisma.user.findMany({ where: { OR: [{ role: "admin" }, { active: true }] } });`,
      `await prisma.user.findMany({ select: { posts: { select: { id: true } } } });`,
      `await prisma.user.findMany({ include: { posts: { where: { published: true } } } });`,
      `await prisma.user.findMany({ orderBy: [{ createdAt: "desc" }] });`,
      `await prisma.user.findMany({ distinct: ["email"] });`,
      `await prisma.user.aggregate({ _count: true });`,
      `await prisma.$transaction([prisma.user.findMany(), prisma.user.count()]);`,
      `await prisma.user.findMany({ where });`,
      `await prisma.user.findMany({ where: { createdAt: where.createdAt } });`,
      `await prisma.user.findMany({ where: { name: { contains: search } } });`,
      `await otherClient.user.findMany();`,
    ].join('\n');

    const res = transformSource(input, { filePath: 'src/routes/users.ts' });
    expect(res.changed).toBe(false);
    expect(res.transformedCount).toBe(0);
    expect(res.code).toBe(input);
    expect(res.manualReview.map((m) => m.line)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    expect(res.manualReview[0]?.reason).toContain('Spread property');
    expect(res.manualReview[1]?.reason).toContain('Non-literal');
    expect(res.manualReview[2]?.reason).toContain('Logical operator "OR"');
    expect(res.manualReview[3]?.reason).toContain('Nested or non-boolean "select"');
    expect(res.manualReview[4]?.reason).toContain('Nested or non-boolean "include"');
    expect(res.manualReview[5]?.reason).toContain('Non-literal "orderBy"');
    expect(res.manualReview[6]?.reason).toContain('distinctOn');
    expect(res.manualReview[7]?.reason).toContain('Unsupported model method "aggregate"');
    expect(res.manualReview[8]?.reason).toContain('Non-callback "$transaction"');
    expect(res.manualReview[9]?.reason).toContain('Non-literal "where"');
    expect(res.manualReview[10]?.reason).toContain('Dynamic expression in "where.createdAt"');
    expect(res.manualReview[11]?.reason).toContain('Dynamic "contains" value');
  });

  it('supports primitive conversions in where and select/include on write queries', () => {
    const input = [
      'const a = await prisma.post.findUnique({ where: { id: Number(id) }, select: { published: true } });',
      'const b = await prisma.user.create({ data: { email, name }, select: { id: true, email: true } });',
      'const c = await prisma.user.update({ where: { id: String(userId) }, data: { name }, include: { posts: true } });',
      'const d = await prisma.post.delete({ where: { id: parseInt(rawId, 10) }, select: { id: true } });',
    ].join('\n');

    const res = transformSource(input, { filePath: 'src/routes/posts.ts' });
    expect(res.manualReview.filter((m) => m.kind !== 'note')).toEqual([]);
    expect(res.manualReview.filter((m) => m.kind === 'note')).toHaveLength(2);
    expect(res.transformedCount).toBe(4);
    expect(res.code).toBe(
      [
        'const a = await db.orm.public.Post.whereUnique({ id: Number(id) }).select("published").first();',
        'const b = await db.orm.public.User.select("id", "email").create({ email, name });',
        'const c = await db.orm.public.User.where({ id: String(userId) }).include("posts").update({ name });',
        'const d = await db.orm.public.Post.where({ id: parseInt(rawId, 10) }).select("id").delete();',
      ].join('\n'),
    );
  });

  it('avoids callback parameter shadowing when user variable matches model initial', () => {
    const input = `
      const u = 18;
      await prisma.user.findMany({ where: { age: { gt: u } } });
    `;
    const res = transformSource(input);
    expect(res.changed).toBe(true);
    expect(res.manualReview).toEqual([]);
    expect(res.code).toContain(`db.orm.public.User.where((_u) => _u.age.gt(u)).all()`);
  });

  it('skips destructured $transaction params and rolls back partially-flagged transactions', () => {
    const destructured = `
      await prisma.$transaction(async ({ user }) => user.findMany());
    `;
    const dRes = transformSource(destructured);
    expect(dRes.changed).toBe(false);
    expect(dRes.manualReview).toHaveLength(1);
    expect(dRes.manualReview[0]?.reason).toContain('Destructured');

    const partial = `
      await prisma.$transaction(async (tx) => {
        await tx.user.create({ data: { email: 'a@b.com' } });
        return tx.user.findMany({ cursor: { id: 1 } });
      });
    `;
    const pRes = transformSource(partial);
    expect(pRes.changed).toBe(false);
    expect(pRes.code).toContain(`prisma.$transaction(async (tx) =>`);
    expect(pRes.code).toContain(`tx.user.create({ data: { email: 'a@b.com' } })`);
    expect(pRes.manualReview).toHaveLength(1);
    expect(pRes.manualReview[0]?.reason).toContain('Transaction left unchanged');
  });

  it('skips queries with inline comments or negative take', () => {
    const withComment = `
      await prisma.user.findMany({ where: { /* tenant */ orgId: 1 } });
    `;
    const cRes = transformSource(withComment);
    expect(cRes.changed).toBe(false);
    expect(cRes.manualReview).toHaveLength(1);
    expect(cRes.manualReview[0]?.reason).toContain('comments');

    const negTake = `
      await prisma.user.findMany({ take: -10 });
    `;
    const nRes = transformSource(negTake);
    expect(nRes.changed).toBe(false);
    expect(nRes.manualReview).toHaveLength(1);
    expect(nRes.manualReview[0]?.reason).toContain('Negative "take"');
  });

  it('adds P2025 behavior notes for rewritten update/delete without rolling back transactions', () => {
    const input = `
      await prisma.$transaction(async (tx) => {
        await tx.user.update({ where: { id: 1 }, data: { name: 'Ada' } });
        return tx.user.delete({ where: { id: 2 } });
      });
    `;
    const res = transformSource(input);
    expect(res.changed).toBe(true);
    expect(res.transformedCount).toBe(3);
    expect(res.code).toContain(`tx.orm.public.User.where({ id: 1 }).update({ name: 'Ada' })`);
    expect(res.code).toContain(`tx.orm.public.User.where({ id: 2 }).delete()`);
    const notes = res.manualReview.filter((m) => m.kind === 'note');
    expect(notes).toHaveLength(2);
    expect(notes.every((m) => m.reason.includes('P2025'))).toBe(true);
    const warnings = res.manualReview.filter((m) => m.kind !== 'note');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.reason).toContain('silently commit');
  });

  it('handles red-team edge cases safely without silent wrong rewrites', () => {
    const schema = `
      model User {
        id Int @id
        email String @unique
        posts Post[]
      }
      model Post {
        id Int @id
        author User @relation(fields: [authorId], references: [id])
        authorId Int
      }
    `;
    const models = parsePrismaSchema(schema);

    // 1. select with relation splits into .select().include() when schema is known
    const relSelect = transformSource(
      `await prisma.user.findUnique({ where: { id: 1 }, select: { id: true, posts: true } });`,
      { models },
    );
    expect(relSelect.code).toBe(
      `await db.orm.public.User.whereUnique({ id: 1 }).select("id").include("posts").first();`,
    );

    // 2. $transaction callback param shadowing prisma
    const txShadow = transformSource(
      `await prisma.$transaction(async (prisma) => prisma.user.findMany());`,
    );
    expect(txShadow.changed).toBe(true);
    expect(txShadow.code).toBe(
      `await db.transaction(async (prisma) => prisma.orm.public.User.all());`,
    );

    // 3. Flagged unsafe patterns
    const unsafe = [
      `await prisma.user.deleteMany();`,
      `await prisma.user.updateMany({ data: { name: 'All' } });`,
      `await prisma.user.create({ data: { email: 'a@b.com', posts: { create: [{ title: 'Hi' }] } } });`,
      `await prisma.user.update({ where: { id: 1 }, data: { age: { increment: 1 } } });`,
      `await prisma.user.findUnique({ where: { email, deletedAt: null } });`,
      `await prisma?.user.findMany();`,
      `await prisma.user.findMany({ skip: -5 });`,
      `await prisma.$transaction(async (tx) => { await tx.$executeRaw\`DELETE FROM "User"\`; return tx.user.findMany(); });`,
    ].join('\n');

    const unsafeRes = transformSource(unsafe);
    expect(unsafeRes.changed).toBe(false);
    expect(unsafeRes.manualReview).toHaveLength(8);
  });

  it('supports --target 8.0.1-dev (updateFirst/deleteFirst) and flags nullable whereUnique', () => {
    const devRes = transformSource(
      [
        `await prisma.user.update({ where: { id: 1 }, data: { name: 'Ada' } });`,
        `await prisma.user.delete({ where: { id: 1 } });`,
      ].join('\n'),
      { target: '8.0.1-dev' },
    );
    expect(devRes.code).toBe(
      [
        `await db.orm.public.User.where({ id: 1 }).updateFirst({ name: 'Ada' });`,
        `await db.orm.public.User.where({ id: 1 }).deleteFirst();`,
      ].join('\n'),
    );
    expect(devRes.manualReview).toHaveLength(2);
    expect(devRes.manualReview[0]?.reason).toContain('updateFirst()');
    expect(devRes.manualReview[1]?.reason).toContain('deleteFirst()');

    const nullableUnique = transformSource(
      [
        `await prisma.user.findUnique({ where: { email: null } });`,
        `await prisma.user.findUniqueOrThrow({ where: { id: maybeId ?? undefined } });`,
      ].join('\n'),
    );
    expect(nullableUnique.changed).toBe(false);
    expect(nullableUnique.manualReview).toHaveLength(2);
    expect(nullableUnique.manualReview[0]?.reason).toContain('ORM.ARGUMENT_INVALID');
    expect(nullableUnique.manualReview[1]?.reason).toContain('ORM.ARGUMENT_INVALID');
  });

  it('flags legacy Prisma error handling (P20xx codes, instanceof, imports) even without rewritten queries', () => {
    const input = [
      `import { Prisma, PrismaClientKnownRequestError } from '@prisma/client';`,
      `import { PrismaClientValidationError } from '@prisma/client/runtime/library';`,
      `export function handleError(err: unknown) {`,
      `  if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2025') return null;`,
      `  if (err instanceof PrismaClientKnownRequestError && err.code !== "P2002") return null;`,
      `  if (err instanceof PrismaClientUnknownRequestError) return null;`,
      `  if (err instanceof PrismaClientValidationError) return null;`,
      `  if ((err as any)?.code === 'P2003') return null;`,
      `  switch ((err as any).code) {`,
      `    case 'P2025':`,
      `      return 'not-found';`,
      `  }`,
      `  return 'other';`,
      `}`,
    ].join('\n');

    const res = transformSource(input);
    expect(res.changed).toBe(false);
    expect(res.transformedCount).toBe(0);
    expect(res.code).toBe(input);
    expect(res.manualReview).toHaveLength(10);
    expect(
      res.manualReview.every(
        (m) =>
          m.kind !== 'note' &&
          m.reason ===
            'Prisma 8 has no P20xx error codes or PrismaClient*Error classes (ADR 305); this error handling will no longer match',
      ),
    ).toBe(true);
  });

  it('flags try-blocks wrapping multiple rewritten writes when catch inspects legacy Prisma errors', () => {
    const input = `
      async function transfer() {
        try {
          await prisma.user.update({ where: { id: 1 }, data: { name: 'A' } });
          await prisma.post.delete({ where: { id: 2 } });
        } catch (e: any) {
          if (e.code === 'P2025') return null;
          throw e;
        }
      }
    `;
    const res = transformSource(input);
    expect(res.changed).toBe(true);
    expect(res.transformedCount).toBe(2);
    expect(res.code).toContain(`db.orm.public.User.where({ id: 1 }).update({ name: 'A' })`);
    expect(res.code).toContain(`db.orm.public.Post.where({ id: 2 }).delete()`);

    const multiWriteItems = res.manualReview.filter((m) =>
      m.reason.includes("the codemod can't tell which result the not-found branch was meant for"),
    );
    expect(multiWriteItems).toHaveLength(1);
    expect(multiWriteItems[0]?.reason).toBe(
      `catch block covers 2 writes; the codemod can't tell which result the not-found branch was meant for`,
    );
  });

  it('supports --or-throw for rc.28 and 8.0.1-dev, inserts helper once, and flags conflicting orThrow', () => {
    const input = [
      `import { db } from './db';`,
      `async function run() {`,
      `  try {`,
      `    const a = await prisma.user.update({ where: { id: 1 }, data: { name: 'Ada' } });`,
      `    const b = await prisma.user.delete({ where: { id: 2 } });`,
      `    return { a, b };`,
      `  } catch (e: any) {`,
      `    if (e.code === 'P2025') return null;`,
      `    throw e;`,
      `  }`,
      `}`,
    ].join('\n');

    const rc28Res = transformSource(input, { orThrow: true });
    expect(rc28Res.changed).toBe(true);
    expect(rc28Res.code).toContain(`orThrow(db.orm.public.User.where({ id: 1 }).update({ name: 'Ada' }))`);
    expect(rc28Res.code).toContain(`orThrow(db.orm.public.User.where({ id: 2 }).delete())`);
    expect(rc28Res.code.match(/class NotFoundError extends Error \{\}/g)).toHaveLength(1);
    expect(rc28Res.code.match(/async function orThrow<T>/g)).toHaveLength(1);
    expect(rc28Res.code.indexOf(`import { db } from './db';`)).toBeLessThan(
      rc28Res.code.indexOf('class NotFoundError extends Error {}'),
    );
    const notes = rc28Res.manualReview.filter((m) => m.kind === 'note');
    expect(notes).toHaveLength(2);
    expect(notes.every((n) => n.reason.includes('NotFoundError') && !n.reason.includes('returns null'))).toBe(true);
    expect(rc28Res.manualReview.some((m) => m.reason.includes('ADR 305'))).toBe(true);

    const devRes = transformSource(input, { orThrow: true, target: '8.0.1-dev' });
    expect(devRes.code).toContain(`orThrow(db.orm.public.User.where({ id: 1 }).updateFirst({ name: 'Ada' }))`);
    expect(devRes.code).toContain(`orThrow(db.orm.public.User.where({ id: 2 }).deleteFirst())`);

    const conflictInput = [
      `function orThrow<T>(v: T): T { return v; }`,
      `await prisma.user.update({ where: { id: 1 }, data: { name: 'Ada' } });`,
    ].join('\n');
    const conflictRes = transformSource(conflictInput, { orThrow: true });
    expect(conflictRes.changed).toBe(true);
    expect(conflictRes.code).toContain(`db.orm.public.User.where({ id: 1 }).update({ name: 'Ada' })`);
    expect(conflictRes.code).not.toContain(`orThrow(db.orm`);
    expect(conflictRes.code).not.toContain(`class NotFoundError`);
    expect(conflictRes.manualReview.some((m) => m.reason.includes('conflicts with --or-throw'))).toBe(true);
  });

  it('keeps default mode output unchanged (snapshot)', () => {
    const fixture = [
      `import { db } from './db';`,
      `export async function updateUser(id: number, name: string) {`,
      `  const updated = await prisma.user.update({ where: { id }, data: { name } });`,
      `  const deleted = await prisma.user.delete({ where: { id } });`,
      `  return { updated, deleted };`,
      `}`,
    ].join('\n');

    const res = transformSource(fixture);
    expect(res.code).toMatchInlineSnapshot(`
      "import { db } from './db';
      export async function updateUser(id: number, name: string) {
        const updated = await db.orm.public.User.where({ id }).update({ name });
        const deleted = await db.orm.public.User.where({ id }).delete();
        return { updated, deleted };
      }"
    `);
  });

  it('handles returned row, null, and rejected write outcomes at runtime under --or-throw', async () => {
    const fixture = `
      export async function updateWithOutcome(mode: 'row' | 'null' | 'reject') {
        const res = await prisma.user.update({ where: { id: 1 }, data: { name: mode } });
        return res;
      }
    `;
    const transformed = transformSource(fixture, { orThrow: true });

    // Replace the Prisma 8 call with a stubbed promise returning row / null / rejection
    const stubbedTs = transformed.code.replace(
      /db\.orm\.public\.User\.where\(\{ id: 1 \}\)\.update\(\{ name: mode \}\)/,
      `stubUpdate(mode)`,
    );
    const js = ts.transpileModule(stubbedTs, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;

    const moduleExports: Record<string, unknown> = {};
    const customErr = new Error('connection lost');
    const stubUpdate = (mode: 'row' | 'null' | 'reject') => {
      if (mode === 'row') return Promise.resolve({ id: 1, name: 'row' });
      if (mode === 'null') return Promise.resolve(null);
      return Promise.reject(customErr);
    };

    vm.runInNewContext(js, { exports: moduleExports, stubUpdate, Error, Promise });
    const updateWithOutcome = moduleExports.updateWithOutcome as (
      mode: 'row' | 'null' | 'reject',
    ) => Promise<unknown>;

    await expect(updateWithOutcome('row')).resolves.toEqual({ id: 1, name: 'row' });
    await expect(updateWithOutcome('null')).rejects.toThrow('Record not found');
    await expect(updateWithOutcome('null')).rejects.toSatisfy(
      (err: unknown) => err instanceof Error && err.constructor.name === 'NotFoundError',
    );
    await expect(updateWithOutcome('reject')).rejects.toBe(customErr);
  });

  it('flags transaction atomicity risk in default mode and rolls back under --or-throw', async () => {
    const input = `
      export async function createAndUpdate(id: number, name: string) {
        return prisma.$transaction(async (tx) => {
          await tx.order.create({ data: { total: 100 } });
          return tx.user.update({ where: { id }, data: { name } });
        });
      }
    `;

    // Default mode: emits transaction-atomicity manual review warning
    const defaultRes = transformSource(input);
    expect(defaultRes.changed).toBe(true);
    const atomicityWarnings = defaultRes.manualReview.filter(
      (m) => m.kind !== 'note' && m.reason.includes('silently commit'),
    );
    expect(atomicityWarnings).toHaveLength(1);

    // --or-throw mode: no atomicity warning, and runtime rollback happens when update returns null
    const orThrowRes = transformSource(input, { orThrow: true });
    expect(orThrowRes.changed).toBe(true);
    expect(
      orThrowRes.manualReview.filter((m) => m.kind !== 'note' && m.reason.includes('silently commit')),
    ).toHaveLength(0);
    expect(orThrowRes.code).toContain(
      `orThrow(tx.orm.public.User.where({ id }).update({ name }))`,
    );

    const js = ts.transpileModule(
      orThrowRes.code
        .replace(/prisma\.\$transaction/, 'db.transaction')
        .replace(/tx\.orm\.public\.Order\.create\(\{ total: 100 \}\)/, 'tx.createOrder({ total: 100 })')
        .replace(/tx\.orm\.public\.User\.where\(\{ id \}\)\.update\(\{ name \}\)/, 'tx.updateUser(id, name)'),
      { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
    ).outputText;

    let committedOrders: Array<{ total: number }> = [];
    const db = {
      async transaction<T>(fn: (tx: { createOrder: (d: { total: number }) => Promise<void>; updateUser: (id: number, name: string) => Promise<{ id: number; name: string } | null> }) => Promise<T>): Promise<T> {
        const pendingOrders: Array<{ total: number }> = [];
        const tx = {
          async createOrder(d: { total: number }) {
            pendingOrders.push(d);
          },
          async updateUser(id: number, name: string) {
            return id === 1 ? { id, name } : null;
          },
        };
        const result = await fn(tx);
        committedOrders = [...committedOrders, ...pendingOrders];
        return result;
      },
    };

    const moduleExports: Record<string, unknown> = {};
    vm.runInNewContext(js, { exports: moduleExports, db, Error, Promise });
    const createAndUpdate = moduleExports.createAndUpdate as (id: number, name: string) => Promise<unknown>;

    await expect(createAndUpdate(999, 'Ghost')).rejects.toSatisfy(
      (err: unknown) => err instanceof Error && err.constructor.name === 'NotFoundError',
    );
    expect(committedOrders).toHaveLength(0);

    await expect(createAndUpdate(1, 'Ada')).resolves.toEqual({ id: 1, name: 'Ada' });
    expect(committedOrders).toEqual([{ total: 100 }]);
  });

  it('preserves leading directives and avoids NotFoundError collisions under --or-throw', () => {
    const directiveInput = [
      `'use server';`,
      `export async function rename(id: number, name: string) {`,
      `  return prisma.user.update({ where: { id }, data: { name } });`,
      `}`,
    ].join('\n');
    const directiveRes = transformSource(directiveInput, { orThrow: true });
    expect(directiveRes.code.startsWith(`'use server';`)).toBe(true);
    expect(directiveRes.code.indexOf(`'use server';`)).toBeLessThan(
      directiveRes.code.indexOf('class NotFoundError extends Error {}'),
    );

    const notFoundConflictInput = [
      `class NotFoundError extends Error {}`,
      `await prisma.user.delete({ where: { id: 1 } });`,
    ].join('\n');
    const conflictRes = transformSource(notFoundConflictInput, { orThrow: true });
    expect(conflictRes.code).not.toContain('orThrow(db.orm');
    expect(
      conflictRes.manualReview.some((m) => m.reason.includes('"NotFoundError" conflicts with --or-throw')),
    ).toBe(true);
  });

  it('enforces whereUnique strictness on upsert and conditional expressions', () => {
    const upsertMultiField = `await prisma.user.upsert({ where: { email: 'a@b.com', tenantId: 1 }, create: { email: 'a@b.com' }, update: { name: 'A' } });`;
    const upsertMultiRes = transformSource(upsertMultiField);
    expect(upsertMultiRes.changed).toBe(false);
    expect(upsertMultiRes.manualReview[0]?.reason).toContain('upsert');

    const upsertNullish = `await prisma.user.upsert({ where: { email: maybeEmail ?? undefined }, create: { email: 'a@b.com' }, update: { name: 'A' } });`;
    const upsertNullishRes = transformSource(upsertNullish);
    expect(upsertNullishRes.changed).toBe(false);
    expect(upsertNullishRes.manualReview[0]?.reason).toContain('ORM.ARGUMENT_INVALID');

    const conditionalWhere = `await prisma.user.findUnique({ where: { id: cond ? id : null } });`;
    const condRes = transformSource(conditionalWhere);
    expect(condRes.changed).toBe(false);
    expect(condRes.manualReview[0]?.reason).toContain('ORM.ARGUMENT_INVALID');
  });

  it('detects array includes error checks and additional PrismaClient error classes', () => {
    const input = `
      import { PrismaClientInitializationError, PrismaClientRustPanicError } from '@prisma/client';
      function isRetryable(err: any) {
        if (err instanceof PrismaClientInitializationError) return true;
        if (err instanceof PrismaClientRustPanicError) return false;
        return ['P2025', 'P2002'].includes(err?.code);
      }
    `;
    const res = transformSource(input);
    expect(res.changed).toBe(false);
    expect(res.manualReview.some((m) => m.snippet.includes("['P2025', 'P2002'].includes"))).toBe(true);
    expect(res.manualReview.some((m) => m.snippet.includes('PrismaClientInitializationError'))).toBe(true);
    expect(res.manualReview.some((m) => m.snippet.includes('PrismaClientRustPanicError'))).toBe(true);
  });

  it('ignores commented-out models in parsePrismaSchema', () => {
    const schema = `
      // model Ghost {
      //   id Int @id
      // }
      /*
      model Shadow {
        id Int @id
      }
      */
      model RealUser {
        id Int @id
        @@schema("app")
      }
    `;
    const models = parsePrismaSchema(schema);
    expect(models.has('ghost')).toBe(false);
    expect(models.has('shadow')).toBe(false);
    expect(models.get('realUser')).toEqual({ modelName: 'RealUser', schema: 'app' });
  });
});
