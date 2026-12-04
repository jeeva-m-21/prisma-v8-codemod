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
    expect(res.manualReview.filter((m) => m.kind !== 'note')).toEqual([]);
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
    expect(res.manualReview).toHaveLength(2);
    expect(res.manualReview.every((m) => m.kind === 'note' && m.reason.includes('P2025'))).toBe(
      true,
    );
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
});
