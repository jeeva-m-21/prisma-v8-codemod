import fs from 'node:fs';

export interface ModelSchemaInfo {
  modelName: string;
  schema?: string;
}

/**
 * Convert a Prisma 7 camelCase delegate name (e.g. `user`, `blogPost`)
 * to its PascalCase model name (`User`, `BlogPost`).
 */
export function toPascalCase(name: string): string {
  if (!name) return name;
  return name.charAt(0).toUpperCase() + name.slice(1);
}

/**
 * Convert a Prisma model name (e.g. `User`, `BlogPost`)
 * to its Prisma 7 client delegate name (`user`, `blogPost`).
 */
export function toDelegateName(modelName: string): string {
  if (!modelName) return modelName;
  return modelName.charAt(0).toLowerCase() + modelName.slice(1);
}

/**
 * Parse a Prisma schema file (`schema.prisma` or `contract.prisma`) and build
 * a lookup map from Prisma 7 delegate name -> `{ modelName, schema? }`.
 */
export function parsePrismaSchema(schemaContent: string): Map<string, ModelSchemaInfo> {
  const models = new Map<string, ModelSchemaInfo>();
  const modelRegex = /^\s*model\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{([\s\S]*?)^\s*\}/gm;

  let match: RegExpExecArray | null;
  while ((match = modelRegex.exec(schemaContent)) !== null) {
    const modelName = match[1];
    const body = match[2] ?? '';
    if (!modelName) continue;

    const schemaAttr = body.match(/@@schema\(\s*["']([^"']+)["']\s*\)/);
    const schema = schemaAttr?.[1];

    models.set(toDelegateName(modelName), {
      modelName,
      ...(schema ? { schema } : {}),
    });
  }

  return models;
}

/**
 * Load and parse a Prisma schema file from disk.
 */
export function loadPrismaSchema(schemaPath: string): Map<string, ModelSchemaInfo> {
  const content = fs.readFileSync(schemaPath, 'utf8');
  return parsePrismaSchema(content);
}
