import fs from 'node:fs';
import path from 'node:path';
import { Project } from 'ts-morph';
import { loadPrismaSchema, ModelSchemaInfo } from './schema.js';
import { ManualReviewItem, PrismaTarget, transformSourceFile } from './transform.js';

interface CliArgs {
  paths: string[];
  dry: boolean;
  write: boolean;
  failOnReview: boolean;
  orThrow: boolean;
  clientName: string;
  ormName: string;
  schemaName: string;
  target: PrismaTarget;
  prismaSchemaPath?: string;
  version: boolean;
  help: boolean;
}

const SUPPORTED_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);
const IGNORED_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', 'coverage']);

function printHelp(): void {
  console.log(`prisma-v8-codemod - Migrate Prisma 7 queries to Prisma 8 fluent ORM API

Usage:
  prisma-v8-codemod <paths...> [options]

Options:
  --dry                     Preview changes without writing files (default if --write omitted)
  --write                   Write transformed files to disk
  --fail-on-review          Exit with code 1 if any queries require manual review
  --or-throw                Wrap single-row update/delete with an inserted orThrow() helper
  --client <expr>           Prisma 7 client identifier/expression (default: "prisma")
  --orm <expr>              Prisma 8 ORM root expression (default: "db.orm")
  --schema <name>           Default Prisma 8 schema namespace (default: "public")
  --target <version>        Target Prisma 8 API: "rc.28" or "8.0.1-dev" (default: "rc.28")
  --prisma-schema <path>    Path to schema.prisma for exact model & @@schema mapping
  -v, --version             Show version number
  -h, --help                Show this help message
`);
}

function getPackageVersion(): string {
  const pkgUrl = new URL('../package.json', import.meta.url);
  const pkg = JSON.parse(fs.readFileSync(pkgUrl, 'utf8')) as { version?: string };
  return pkg.version ?? '0.0.0';
}

export function parseCliArgs(argv: string[]): CliArgs {
  const args: CliArgs = {
    paths: [],
    dry: false,
    write: false,
    failOnReview: false,
    orThrow: false,
    clientName: 'prisma',
    ormName: 'db.orm',
    schemaName: 'public',
    target: 'rc.28',
    version: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token) continue;

    if (token === '-h' || token === '--help') {
      args.help = true;
    } else if (token === '-v' || token === '--version') {
      args.version = true;
    } else if (token === '--dry' || token === '--dry-run') {
      args.dry = true;
    } else if (token === '--write' || token === '-w') {
      args.write = true;
    } else if (token === '--fail-on-review') {
      args.failOnReview = true;
    } else if (token === '--or-throw') {
      args.orThrow = true;
    } else if (token === '--client') {
      const val = argv[++i];
      if (!val) throw new Error('Missing value for --client');
      args.clientName = val;
    } else if (token === '--orm') {
      const val = argv[++i];
      if (!val) throw new Error('Missing value for --orm');
      args.ormName = val;
    } else if (token === '--schema') {
      const val = argv[++i];
      if (!val) throw new Error('Missing value for --schema');
      args.schemaName = val;
    } else if (token === '--target') {
      const val = argv[++i];
      if (val !== 'rc.28' && val !== '8.0.1-dev') {
        throw new Error('Invalid value for --target (expected "rc.28" or "8.0.1-dev")');
      }
      args.target = val;
    } else if (token === '--prisma-schema') {
      const val = argv[++i];
      if (!val) throw new Error('Missing value for --prisma-schema');
      args.prismaSchemaPath = val;
    } else if (token.startsWith('-')) {
      throw new Error(`Unknown option: ${token}`);
    } else {
      args.paths.push(token);
    }
  }

  if (!args.write) {
    args.dry = true;
  }

  return args;
}

function collectFiles(targetPaths: string[]): string[] {
  const files = new Set<string>();

  function walk(entryPath: string): void {
    const resolved = path.resolve(entryPath);
    if (!fs.existsSync(resolved)) {
      throw new Error(`Path does not exist: ${entryPath}`);
    }
    const stat = fs.statSync(resolved);
    if (stat.isFile()) {
      if (SUPPORTED_EXTENSIONS.has(path.extname(resolved))) {
        files.add(resolved);
      }
      return;
    }
    if (stat.isDirectory()) {
      for (const entry of fs.readdirSync(resolved, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          if (!IGNORED_DIRS.has(entry.name)) {
            walk(path.join(resolved, entry.name));
          }
        } else if (entry.isFile() && SUPPORTED_EXTENSIONS.has(path.extname(entry.name))) {
          files.add(path.join(resolved, entry.name));
        }
      }
    }
  }

  for (const p of targetPaths) {
    walk(p);
  }

  return Array.from(files).sort();
}

function printLineDiff(filePath: string, before: string, after: string): void {
  const rel = path.relative(process.cwd(), filePath) || filePath;
  console.log(`\n--- ${rel} (before)`);
  console.log(`+++ ${rel} (after)`);

  const a = before.split('\n');
  const b = after.split('\n');
  // Trim common prefix and suffix before running LCS to keep memory bounded
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) {
    start++;
  }
  let endA = a.length - 1;
  let endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    endA--;
    endB--;
  }

  const m = endA - start + 1;
  const n = endB - start + 1;
  if (m === 0 && n === 0) return;

  if (m * n > 2_000_000) {
    for (let i = 0; i < m; i++) {
      console.log(`- L${start + i + 1}: ${a[start + i]}`);
    }
    for (let j = 0; j < n; j++) {
      console.log(`+ L${start + j + 1}: ${b[start + j]}`);
    }
    return;
  }

  // LCS table for clean line-by-line diff without shifting subsequent line numbers
  const dp: number[][] = Array.from({ length: m + 1 }, () => Array<number>(n + 1).fill(0));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i]![j] =
        a[start + i] === b[start + j]
          ? 1 + dp[i + 1]![j + 1]!
          : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    }
  }

  let i = 0;
  let j = 0;
  while (i < m || j < n) {
    if (i < m && j < n && a[start + i] === b[start + j]) {
      i++;
      j++;
    } else if (j < n && (i === m || dp[i]![j + 1]! >= dp[i + 1]![j]!)) {
      console.log(`+ L${start + j + 1}: ${b[start + j]}`);
      j++;
    } else if (i < m) {
      console.log(`- L${start + i + 1}: ${a[start + i]}`);
      i++;
    }
  }
}

function main(): void {
  const args = parseCliArgs(process.argv.slice(2));

  if (args.version) {
    console.log(getPackageVersion());
    process.exit(0);
  }

  if (args.help || args.paths.length === 0) {
    printHelp();
    process.exit(args.help ? 0 : 1);
  }

  let models: Map<string, ModelSchemaInfo> | undefined;
  const schemaCandidate =
    args.prismaSchemaPath ??
    (fs.existsSync(path.resolve('prisma/schema.prisma'))
      ? path.resolve('prisma/schema.prisma')
      : undefined);

  if (schemaCandidate) {
    models = loadPrismaSchema(path.resolve(schemaCandidate));
  }

  const files = collectFiles(args.paths);
  if (files.length === 0) {
    console.log('No matching TypeScript/JavaScript files found.');
    return;
  }

  const project = new Project({
    skipAddingFilesFromTsConfig: true,
    compilerOptions: { allowJs: true },
  });

  let filesChanged = 0;
  let totalTransformed = 0;
  const allManualReview: ManualReviewItem[] = [];

  for (const filePath of files) {
    const before = fs.readFileSync(filePath, 'utf8');
    const sourceFile = project.addSourceFileAtPath(filePath);
    const result = transformSourceFile(sourceFile, {
      clientName: args.clientName,
      ormName: args.ormName,
      schemaName: args.schemaName,
      target: args.target,
      orThrow: args.orThrow,
      models,
    });

    allManualReview.push(...result.manualReview);

    if (result.changed) {
      filesChanged += 1;
      totalTransformed += result.transformedCount;
      if (args.write) {
        fs.writeFileSync(filePath, result.code, 'utf8');
        const rel = path.relative(process.cwd(), filePath) || filePath;
        console.log(`Updated ${rel} (${result.transformedCount} queries)`);
      } else {
        printLineDiff(filePath, before, result.code);
      }
    }
  }

  console.log('\n=== Summary ===');
  console.log(`Mode: ${args.write ? 'write' : 'dry-run'}`);
  console.log(`Files scanned: ${files.length}`);
  console.log(`Files changed: ${filesChanged}`);
  console.log(`Queries transformed: ${totalTransformed}`);

  if (allManualReview.length > 0) {
    console.log(`\n=== Manual Review Needed (${allManualReview.length}) ===`);
    for (const item of allManualReview) {
      const rel = path.relative(process.cwd(), item.filePath) || item.filePath;
      console.log(`- ${rel}:${item.line}:${item.column} — ${item.reason}`);
      console.log(`  ${item.snippet}`);
    }
    if (args.failOnReview && allManualReview.some((m) => m.kind !== 'note')) {
      process.exit(1);
    }
  }
}

try {
  main();
} catch (err) {
  console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
