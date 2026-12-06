import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { transformSource } from '../dist/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const targetDir = path.resolve(process.argv[2] ?? '/tmp/prisma8-typecheck');

const prisma7Fixture = `
export async function runAllQueries(
  id: number,
  email: string,
  name: string,
) {
  const users = await prisma.user.findMany({
    where: { active: true },
    select: { id: true, email: true },
    orderBy: { id: 'desc' },
    take: 10,
    skip: 5,
  });
  const firstUser = await prisma.user.findUnique({ where: { email: 'a@b.com' } });
  const firstOrThrow = await prisma.user.findUniqueOrThrow({ where: { id: Number(id) } });
  const withPosts = await prisma.user.findMany({ include: { posts: true } });
  const filtered = await prisma.user.findMany({
    where: {
      age: { gt: 18 },
      email: { contains: '@prisma.io' },
      id: { in: [1, 2, 3] },
    },
  });
  const created = await prisma.user.create({
    data: { id: 1, email, age: 20, active: true },
    select: { id: true, email: true },
  });
  const createdCount: { count: number } = await prisma.user.createMany({
    data: [{ id: 2, email: 'c@d.com', age: 25, active: true }],
  });
  const updated = await prisma.user.update({
    where: { id: 1 },
    data: { name },
    select: { id: true, name: true },
  });
  const updatedCount: { count: number } = await prisma.user.updateMany({
    where: { active: false },
    data: { active: true },
  });
  const deleted = await prisma.user.delete({
    where: { id: 1 },
    select: { id: true },
  });
  const deletedCount: { count: number } = await prisma.user.deleteMany({
    where: { active: false },
  });
  const total: number = await prisma.user.count({ where: { active: true } });
  const upserted = await prisma.user.upsert({
    where: { email: 'a@b.com' },
    create: { id: 1, email: 'a@b.com', age: 20, active: true },
    update: { name: 'Updated' },
  });
  const txRes = await prisma.$transaction(async (tx) => {
    return tx.user.findFirst({ where: { id: 1 } });
  });
  return {
    users,
    firstUser,
    firstOrThrow,
    withPosts,
    filtered,
    created,
    createdCount,
    updated,
    updatedCount,
    deleted,
    deletedCount,
    total,
    upserted,
    txRes,
  };
}
`;

const orThrowFixture = `
import { strict as assert } from 'node:assert';

export async function runOrThrowQueries(id: number, name: string) {
  const updated = await prisma.user.update({
    where: { id },
    data: { name },
  });
  const updatedSelected = await prisma.user.update({
    where: { id },
    data: { name },
    select: { id: true, name: true },
  });
  const deleted = await prisma.user.delete({
    where: { id },
  });
  assert.ok(updated);
  return { updated, updatedSelected, deleted };
}
`;

const result = transformSource(prisma7Fixture, { filePath: 'fixture.ts' });
const skipped = result.manualReview.filter((m) => m.kind !== 'note');
if (skipped.length > 0) {
  console.error('Unexpected manualReview items:', skipped);
  process.exit(1);
}
if (result.transformedCount === 0) {
  console.error('Expected transformed queries, got 0');
  process.exit(1);
}

const orThrowResult = transformSource(orThrowFixture, {
  filePath: 'or-throw-fixture.ts',
  orThrow: true,
});
const orThrowSkipped = orThrowResult.manualReview.filter((m) => m.kind !== 'note');
if (orThrowSkipped.length > 0) {
  console.error('Unexpected orThrow manualReview items:', orThrowSkipped);
  process.exit(1);
}
if (orThrowResult.transformedCount !== 3) {
  console.error('Expected 3 transformed orThrow queries, got', orThrowResult.transformedCount);
  process.exit(1);
}

const contractPreamble = `import postgres from '@prisma/orm-postgres/runtime';
import { defineContract, field, model, rel, type } from '@prisma/orm-postgres/contract-builder';

const User = model('User', {
  fields: {
    id: field.column(type.Int()).id(),
    email: field.column(type.String()).unique(),
    name: field.column(type.String()).optional(),
    age: field.column(type.Int()),
    active: field.column(type.Boolean()),
  },
});

const Post = model('Post', {
  fields: {
    id: field.column(type.Int()).id(),
    title: field.column(type.String()),
    published: field.column(type.Boolean()),
    authorId: field.column(type.Int()),
  },
}).relations({
  author: rel.belongsTo(User, { from: 'authorId', to: 'id' }),
});

const UserWithPosts = User.relations({
  posts: rel.hasMany(Post, { by: 'authorId' }),
});

const contract = defineContract({ models: { User: UserWithPosts, Post } });
const db = postgres({ contract });`;

const verifySource = `${contractPreamble}

${result.code}
`;

const verifyOrThrowSource = `${orThrowResult.code}

${contractPreamble}
`;

fs.mkdirSync(targetDir, { recursive: true });
fs.writeFileSync(
  path.join(targetDir, 'tsconfig.json'),
  JSON.stringify(
    {
      compilerOptions: {
        target: 'ES2022',
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        strict: true,
        noEmit: true,
        skipLibCheck: true,
      },
      include: ['verify.ts', 'verify-or-throw.ts'],
    },
    null,
    2,
  ),
);
fs.writeFileSync(path.join(targetDir, 'verify.ts'), verifySource);
fs.writeFileSync(path.join(targetDir, 'verify-or-throw.ts'), verifyOrThrowSource);

const tscBin = path.join(targetDir, 'node_modules', '.bin', 'tsc');
execFileSync(tscBin, ['--noEmit'], { cwd: targetDir, stdio: 'inherit' });
console.log(
  `Verified ${result.transformedCount + orThrowResult.transformedCount} transformed queries (including ${orThrowResult.transformedCount} --or-throw) against Prisma 8 types in ${path.relative(process.cwd(), __dirname)}`,
);
