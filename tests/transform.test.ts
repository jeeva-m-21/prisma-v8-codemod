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

  it('transforms findMany with chained options in deterministic order', () => {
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
      `db.orm.public.User.where({ role: "admin" }).select({ id: true, email: true }).include({ posts: true }).orderBy({ createdAt: "desc" }).take(10).skip(20).all()`,
    );
  });

  it('transforms findFirst and shorthand properties', () => {
    const res = transformSource(`const user = await prisma.user.findFirst({ where, take: 1 });`);
    expect(res.code).toBe(`const user = await db.orm.public.User.where(where).take(1).first();`);
  });

  it('transforms findUnique using whereUnique', () => {
    const res = transformSource(
      `const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true } });`,
    );
    expect(res.code).toBe(
      `const user = await db.orm.public.User.whereUnique({ id: userId }).select({ id: true }).first();`,
    );
  });

  it('transforms create, update, delete, count, and upsert', () => {
    const input = [
      `await prisma.user.create({ data: { name: "Ada" } });`,
      `await prisma.user.create({ data });`,
      `await prisma.user.update({ where: { id: 1 }, data: { name: "Grace" } });`,
      `await prisma.user.delete({ where: { id: 1 } });`,
      `await prisma.user.count();`,
      `await prisma.user.count({ where: { active: true } });`,
      `await prisma.user.upsert({ where: { email }, create: { email }, update: { name: "Ada" } });`,
    ].join('\n');

    const res = transformSource(input);
    expect(res.changed).toBe(true);
    expect(res.transformedCount).toBe(7);
    expect(res.manualReview).toEqual([]);
    expect(res.code).toBe(
      [
        `await db.orm.public.User.create({ data: { name: "Ada" } });`,
        `await db.orm.public.User.create({ data });`,
        `await db.orm.public.User.where({ id: 1 }).update({ data: { name: "Grace" } });`,
        `await db.orm.public.User.where({ id: 1 }).delete();`,
        `await db.orm.public.User.count();`,
        `await db.orm.public.User.where({ active: true }).count();`,
        `await db.orm.public.User.upsert({ conflictOn: { email }, create: { email }, update: { name: "Ada" } });`,
      ].join('\n'),
    );
  });

  it('supports custom client, orm, and schema names', () => {
    const res = transformSource(`const rows = await ctx.prisma.blogPost.findMany({ where: { published: true } });`, {
      clientName: 'ctx.prisma',
      ormName: 'orm',
      schemaName: 'app',
    });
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

  it('skips unsafe or unsupported calls and records manualReview items', () => {
    const input = [
      `await prisma.user.findMany({ ...opts });`,
      `await prisma.user.findMany(queryOpts);`,
      `await prisma.user.findMany({ where: { active: true }, cursor: { id: 5 } });`,
      `await prisma.user.createMany({ data: users });`,
      `await prisma.$transaction(async (tx) => tx.user.findMany());`,
      `await otherClient.user.findMany();`,
    ].join('\n');

    const res = transformSource(input, { filePath: 'src/routes/users.ts' });
    expect(res.changed).toBe(false);
    expect(res.transformedCount).toBe(0);
    expect(res.code).toBe(input);
    expect(res.manualReview).toHaveLength(5);
    expect(res.manualReview.map((m) => m.line)).toEqual([1, 2, 3, 4, 5]);
    expect(res.manualReview[0]?.reason).toContain('Spread property');
    expect(res.manualReview[1]?.reason).toContain('Non-literal');
    expect(res.manualReview[2]?.reason).toContain('Unsupported option "cursor"');
    expect(res.manualReview[3]?.reason).toContain('Unsupported model method "createMany"');
    expect(res.manualReview[4]?.reason).toContain('Client method "$transaction"');
  });
});
