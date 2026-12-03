import {
  CallExpression,
  Node,
  ObjectLiteralExpression,
  Project,
  PropertyAccessExpression,
  SourceFile,
  SyntaxKind,
} from 'ts-morph';
import { ModelSchemaInfo, toPascalCase } from './schema.js';

export interface TransformOptions {
  /** Prisma 7 client identifier or member expression (default: "prisma") */
  clientName?: string;
  /** Prisma 8 ORM root expression (default: "db.orm") */
  ormName?: string;
  /** Default database schema namespace in Prisma 8 (default: "public") */
  schemaName?: string;
  /** Optional map of Prisma 7 delegate name -> Prisma 8 model/schema info */
  models?: Map<string, ModelSchemaInfo>;
}

export interface ManualReviewItem {
  filePath: string;
  line: number;
  column: number;
  reason: string;
  snippet: string;
}

export interface TransformResult {
  code: string;
  changed: boolean;
  transformedCount: number;
  manualReview: ManualReviewItem[];
}

interface ExtractedOption {
  valueText: string;
  isShorthand: boolean;
}

const CLIENT_SPECIAL_METHODS = new Set([
  '$transaction',
  '$queryRaw',
  '$executeRaw',
  '$queryRawUnsafe',
  '$executeRawUnsafe',
  '$connect',
  '$disconnect',
  '$on',
  '$use',
  '$extends',
]);

const READ_METHODS = new Set(['findMany', 'findFirst', 'findUnique']);
const SUPPORTED_MODEL_METHODS = new Set([
  'findMany',
  'findFirst',
  'findUnique',
  'create',
  'update',
  'delete',
  'count',
  'upsert',
]);

const READ_OPTION_ORDER = ['where', 'select', 'include', 'orderBy', 'take', 'skip'] as const;

function normalizeExprText(text: string): string {
  return text.replace(/\s+/g, '');
}

function getSnippet(node: Node): string {
  const raw = node.getText().replace(/\s+/g, ' ').trim();
  return raw.length > 90 ? `${raw.slice(0, 87)}...` : raw;
}

function extractObjectOptions(
  obj: ObjectLiteralExpression,
): { options: Map<string, ExtractedOption> } | { error: string } {
  const options = new Map<string, ExtractedOption>();

  for (const prop of obj.getProperties()) {
    if (Node.isSpreadAssignment(prop)) {
      return { error: 'Spread property in query options cannot be safely transformed' };
    }
    if (Node.isShorthandPropertyAssignment(prop)) {
      const name = prop.getName();
      options.set(name, { valueText: name, isShorthand: true });
      continue;
    }
    if (Node.isPropertyAssignment(prop)) {
      const nameNode = prop.getNameNode();
      if (Node.isComputedPropertyName(nameNode)) {
        return { error: 'Computed property name in query options cannot be safely transformed' };
      }
      const name = prop.getName();
      const initializer = prop.getInitializer();
      if (!initializer) {
        return { error: `Missing initializer for option "${name}"` };
      }
      options.set(name, { valueText: initializer.getText(), isShorthand: false });
      continue;
    }
    return { error: 'Unsupported property syntax in query options' };
  }

  return { options };
}

function formatObjectField(key: string, opt: ExtractedOption): string {
  return opt.isShorthand && opt.valueText === key ? key : `${key}: ${opt.valueText}`;
}

function buildReplacement(
  base: string,
  methodName: string,
  args: Node[],
): { replacement: string } | { skipReason: string } {
  if (args.length > 1) {
    return { skipReason: `Expected at most 1 argument for "${methodName}", got ${args.length}` };
  }

  if (args.length === 0) {
    if (methodName === 'findMany') return { replacement: `${base}.all()` };
    if (methodName === 'findFirst') return { replacement: `${base}.first()` };
    if (methodName === 'count') return { replacement: `${base}.count()` };
    return { skipReason: `Method "${methodName}" called without arguments requires manual review` };
  }

  const arg = args[0]!;
  if (!Node.isObjectLiteralExpression(arg)) {
    return { skipReason: `Non-literal options argument in "${methodName}" cannot be safely transformed` };
  }

  const extracted = extractObjectOptions(arg);
  if ('error' in extracted) {
    return { skipReason: extracted.error };
  }
  const { options } = extracted;

  if (READ_METHODS.has(methodName)) {
    const allowed = new Set<string>(READ_OPTION_ORDER);
    for (const key of options.keys()) {
      if (!allowed.has(key)) {
        return { skipReason: `Unsupported option "${key}" in "${methodName}"` };
      }
    }

    if (methodName === 'findUnique' && !options.has('where')) {
      return { skipReason: `Method "findUnique" without "where" requires manual review` };
    }

    const parts: string[] = [base];
    for (const key of READ_OPTION_ORDER) {
      const opt = options.get(key);
      if (!opt) continue;
      if (key === 'where' && methodName === 'findUnique') {
        parts.push(`.whereUnique(${opt.valueText})`);
      } else {
        parts.push(`.${key}(${opt.valueText})`);
      }
    }

    const terminal = methodName === 'findMany' ? '.all()' : '.first()';
    parts.push(terminal);
    return { replacement: parts.join('') };
  }

  if (methodName === 'create') {
    for (const key of options.keys()) {
      if (key !== 'data') {
        return { skipReason: `Option "${key}" in "create" requires manual review` };
      }
    }
    const data = options.get('data');
    if (!data) {
      return { skipReason: `Method "create" without "data" requires manual review` };
    }
    return { replacement: `${base}.create({ ${formatObjectField('data', data)} })` };
  }

  if (methodName === 'update') {
    for (const key of options.keys()) {
      if (key !== 'where' && key !== 'data') {
        return { skipReason: `Option "${key}" in "update" requires manual review` };
      }
    }
    const where = options.get('where');
    const data = options.get('data');
    if (!where || !data) {
      return { skipReason: `Method "update" requires both "where" and "data"` };
    }
    return {
      replacement: `${base}.where(${where.valueText}).update({ ${formatObjectField('data', data)} })`,
    };
  }

  if (methodName === 'delete') {
    for (const key of options.keys()) {
      if (key !== 'where') {
        return { skipReason: `Option "${key}" in "delete" requires manual review` };
      }
    }
    const where = options.get('where');
    if (!where) {
      return { skipReason: `Method "delete" requires "where"` };
    }
    return { replacement: `${base}.where(${where.valueText}).delete()` };
  }

  if (methodName === 'count') {
    for (const key of options.keys()) {
      if (key !== 'where') {
        return { skipReason: `Option "${key}" in "count" requires manual review` };
      }
    }
    const where = options.get('where');
    return {
      replacement: where ? `${base}.where(${where.valueText}).count()` : `${base}.count()`,
    };
  }

  if (methodName === 'upsert') {
    for (const key of options.keys()) {
      if (key !== 'where' && key !== 'create' && key !== 'update') {
        return { skipReason: `Option "${key}" in "upsert" requires manual review` };
      }
    }
    const where = options.get('where');
    const create = options.get('create');
    const update = options.get('update');
    if (!where || !create || !update) {
      return { skipReason: `Method "upsert" requires "where", "create", and "update"` };
    }
    return {
      replacement: `${base}.upsert({ conflictOn: ${where.valueText}, ${formatObjectField('create', create)}, ${formatObjectField('update', update)} })`,
    };
  }

  return { skipReason: `Unsupported method "${methodName}"` };
}

/**
 * Transform a `ts-morph` SourceFile in-place from Prisma 7 to Prisma 8 queries.
 */
export function transformSourceFile(
  sourceFile: SourceFile,
  options: TransformOptions = {},
): TransformResult {
  const clientName = normalizeExprText(options.clientName ?? 'prisma');
  const ormName = options.ormName ?? 'db.orm';
  const defaultSchema = options.schemaName ?? 'public';
  const models = options.models;

  const manualReview: ManualReviewItem[] = [];
  let transformedCount = 0;

  // Iterate in reverse source order (innermost/later nodes first) so AST edits
  // do not invalidate earlier CallExpressions.
  const calls = sourceFile.getDescendantsOfKind(SyntaxKind.CallExpression);

  for (let i = calls.length - 1; i >= 0; i--) {
    const call = calls[i];
    if (!call || call.wasForgotten()) continue;

    const expr = call.getExpression();
    if (!Node.isPropertyAccessExpression(expr)) continue;

    const methodName = expr.getName();
    const receiver = expr.getExpression();
    const receiverText = normalizeExprText(receiver.getText());

    // Case 1: Client-level special method, e.g. prisma.$transaction(...)
    if (receiverText === clientName && CLIENT_SPECIAL_METHODS.has(methodName)) {
      const { line, column } = sourceFile.getLineAndColumnAtPos(call.getStart());
      manualReview.push({
        filePath: sourceFile.getFilePath(),
        line,
        column,
        reason: `Client method "${methodName}" requires manual migration`,
        snippet: getSnippet(call),
      });
      continue;
    }

    // Case 2: Model-level method, e.g. prisma.user.findMany(...)
    if (!Node.isPropertyAccessExpression(receiver)) continue;
    const modelAccess: PropertyAccessExpression = receiver;
    const clientExpr = modelAccess.getExpression();
    if (normalizeExprText(clientExpr.getText()) !== clientName) continue;

    const delegateName = modelAccess.getName();
    const { line, column } = sourceFile.getLineAndColumnAtPos(call.getStart());

    if (!SUPPORTED_MODEL_METHODS.has(methodName)) {
      manualReview.push({
        filePath: sourceFile.getFilePath(),
        line,
        column,
        reason: `Unsupported model method "${methodName}" on "${delegateName}"`,
        snippet: getSnippet(call),
      });
      continue;
    }

    const modelInfo = models?.get(delegateName);
    const modelName = modelInfo?.modelName ?? toPascalCase(delegateName);
    const schema = modelInfo?.schema ?? defaultSchema;
    const base = `${ormName}.${schema}.${modelName}`;

    const result = buildReplacement(base, methodName, call.getArguments());
    if ('skipReason' in result) {
      manualReview.push({
        filePath: sourceFile.getFilePath(),
        line,
        column,
        reason: result.skipReason,
        snippet: getSnippet(call),
      });
      continue;
    }

    call.replaceWithText(result.replacement);
    transformedCount += 1;
  }

  manualReview.reverse();

  return {
    code: sourceFile.getFullText(),
    changed: transformedCount > 0,
    transformedCount,
    manualReview,
  };
}

/**
 * Transform a TypeScript/JavaScript source string from Prisma 7 to Prisma 8.
 */
export function transformSource(
  code: string,
  options: TransformOptions & { filePath?: string } = {},
): TransformResult {
  const project = new Project({
    useInMemoryFileSystem: true,
    compilerOptions: { allowJs: true },
  });
  const sourceFile = project.createSourceFile(options.filePath ?? 'input.ts', code);
  return transformSourceFile(sourceFile, options);
}
