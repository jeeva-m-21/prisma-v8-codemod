import {
  CallExpression,
  Node,
  ObjectLiteralExpression,
  Project,
  PropertyAccessExpression,
  SourceFile,
  SyntaxKind,
  TryStatement,
} from 'ts-morph';
import { ModelSchemaInfo, toPascalCase } from './schema.js';

export type PrismaTarget = 'rc.28' | '8.0.1-dev';

export interface TransformOptions {
  /** Prisma 7 client identifier or member expression (default: "prisma") */
  clientName?: string;
  /** Prisma 8 ORM root expression (default: "db.orm") */
  ormName?: string;
  /** Default database schema namespace in Prisma 8 (default: "public") */
  schemaName?: string;
  /** Target Prisma 8 API version (default: "rc.28") */
  target?: PrismaTarget;
  /** Wrap single-row update/delete calls with an inserted orThrow() helper */
  orThrow?: boolean;
  /** Optional map of Prisma 7 delegate name -> Prisma 8 model/schema info */
  models?: Map<string, ModelSchemaInfo>;
}

export interface ManualReviewItem {
  filePath: string;
  line: number;
  column: number;
  reason: string;
  snippet: string;
  /** 'skip' = query left untouched; 'note' = rewritten with a runtime behavior warning */
  kind?: 'skip' | 'note';
}

export interface TransformResult {
  code: string;
  changed: boolean;
  transformedCount: number;
  manualReview: ManualReviewItem[];
}

interface ExtractedOption {
  node: Node;
  valueText: string;
  isShorthand: boolean;
}

const CLIENT_SPECIAL_METHODS = new Set([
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

const READ_METHODS = new Set([
  'findMany',
  'findFirst',
  'findFirstOrThrow',
  'findUnique',
  'findUniqueOrThrow',
]);

const SUPPORTED_MODEL_METHODS = new Set([
  'findMany',
  'findFirst',
  'findFirstOrThrow',
  'findUnique',
  'findUniqueOrThrow',
  'create',
  'createMany',
  'update',
  'updateMany',
  'delete',
  'deleteMany',
  'count',
  'upsert',
]);

const WRITE_METHODS = new Set([
  'create',
  'createMany',
  'update',
  'updateMany',
  'delete',
  'deleteMany',
  'upsert',
]);

const LEGACY_PRISMA_ERROR_CODE_RE = /^P\d{4}$/;
const LEGACY_PRISMA_ERROR_CLASSES = new Set([
  'PrismaClientKnownRequestError',
  'PrismaClientValidationError',
  'PrismaClientUnknownRequestError',
  'PrismaClientInitializationError',
  'PrismaClientRustPanicError',
]);
const LEGACY_PRISMA_ERROR_REASON =
  'Prisma 8 has no P20xx error codes or PrismaClient*Error classes (ADR 305); this error handling will no longer match';

const OR_THROW_HELPER = [
  'class NotFoundError extends Error {}',
  'async function orThrow<T>(result: Promise<T | null>, message = "Record not found"): Promise<T> {',
  '  const row = await result;',
  '  if (row === null) throw new NotFoundError(message);',
  '  return row;',
  '}',
].join('\n');

const READ_OPTION_ORDER = [
  'where',
  'select',
  'include',
  'orderBy',
  'distinct',
  'take',
  'skip',
] as const;

function normalizeExprText(text: string): string {
  return text.replace(/\s+/g, '');
}

function getSnippet(node: Node): string {
  const raw = node.getText().replace(/\s+/g, ' ').trim();
  return raw.length > 90 ? `${raw.slice(0, 87)}...` : raw;
}

function getDbRoot(ormName: string): string {
  if (ormName.endsWith('.orm')) {
    return ormName.slice(0, -4) || 'db';
  }
  return 'db';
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
      options.set(name, { node: prop.getNameNode(), valueText: name, isShorthand: true });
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
      options.set(name, { node: initializer, valueText: initializer.getText(), isShorthand: false });
      continue;
    }
    return { error: 'Unsupported property syntax in query options' };
  }

  return { options };
}

const SIMPLE_COMPARISON_OPS = new Set(['gt', 'gte', 'lt', 'lte', 'in']);
const STRING_PATTERN_OPS = new Set(['contains', 'startsWith', 'endsWith']);

function buildFieldOperatorChains(
  field: string,
  opObj: ObjectLiteralExpression,
  paramName: string,
): { chains: string[] } | { skipReason: string } {
  const props = opObj.getProperties();
  if (props.length === 0) {
    return { skipReason: `Empty filter object in "where.${field}" requires manual review` };
  }

  let modeValue: 'insensitive' | 'default' | undefined;
  const entries: Array<{ key: string; init: Node }> = [];

  for (const prop of props) {
    if (Node.isSpreadAssignment(prop) || !Node.isPropertyAssignment(prop)) {
      return { skipReason: `Complex filter syntax in "where.${field}" requires manual review` };
    }
    if (Node.isComputedPropertyName(prop.getNameNode())) {
      return { skipReason: `Computed filter key in "where.${field}" requires manual review` };
    }
    const key = prop.getName();
    const init = prop.getInitializer();
    if (!init) {
      return { skipReason: `Missing value for "${field}.${key}"` };
    }
    if (key === 'mode') {
      if (!Node.isStringLiteral(init)) {
        return { skipReason: `Dynamic "mode" in "where.${field}" requires manual review` };
      }
      const val = init.getLiteralValue();
      if (val !== 'insensitive' && val !== 'default') {
        return { skipReason: `Unsupported "mode" "${val}" in "where.${field}"` };
      }
      modeValue = val;
      continue;
    }
    entries.push({ key, init });
  }

  if (entries.length === 0) {
    return { skipReason: `Filter "mode" without string operator in "where.${field}" requires manual review` };
  }

  const chains: string[] = [];
  for (const { key, init } of entries) {
    if (SIMPLE_COMPARISON_OPS.has(key)) {
      if (modeValue) {
        return { skipReason: `"mode" is not valid with "${key}" in "where.${field}"` };
      }
      chains.push(`.where((${paramName}) => ${paramName}.${field}.${key}(${init.getText()}))`);
      continue;
    }

    if (STRING_PATTERN_OPS.has(key)) {
      if (!Node.isStringLiteral(init)) {
        return {
          skipReason: `Dynamic "${key}" value in "where.${field}" requires manual review (LIKE wildcards cannot be statically escaped)`,
        };
      }
      const raw = init.getLiteralValue();
      if (raw.includes('%') || raw.includes('_')) {
        return {
          skipReason: `String "${key}" in "where.${field}" contains SQL wildcard characters (% or _) and requires manual review`,
        };
      }
      const likeMethod = modeValue === 'insensitive' ? 'ilike' : 'like';
      const pattern =
        key === 'contains' ? `%${raw}%` : key === 'startsWith' ? `${raw}%` : `%${raw}`;
      chains.push(
        `.where((${paramName}) => ${paramName}.${field}.${likeMethod}(${JSON.stringify(pattern)}))`,
      );
      continue;
    }

    return {
      skipReason: `Unsupported filter operator "${key}" in "where.${field}" requires manual review`,
    };
  }

  return { chains };
}

function buildWhereChains(
  expr: Node,
  paramName: string,
  allowOperators: boolean,
): { chains: string[] } | { skipReason: string } {
  if (!Node.isObjectLiteralExpression(expr)) {
    return {
      skipReason: `Non-literal "where" expression may contain filter operators and requires manual review`,
    };
  }

  const eqFields: string[] = [];
  const opChains: string[] = [];

  for (const prop of expr.getProperties()) {
    if (Node.isSpreadAssignment(prop)) {
      return {
        skipReason: `Spread property in "where" may contain filter operators and requires manual review`,
      };
    }
    if (Node.isShorthandPropertyAssignment(prop)) {
      eqFields.push(prop.getName());
      continue;
    }
    if (Node.isPropertyAssignment(prop)) {
      const nameNode = prop.getNameNode();
      if (Node.isComputedPropertyName(nameNode)) {
        return { skipReason: `Computed property in "where" requires manual review` };
      }
      const name = prop.getName();
      if (name === 'AND' || name === 'OR' || name === 'NOT') {
        return {
          skipReason: `Logical operator "${name}" in "where" requires callback syntax in Prisma 8`,
        };
      }
      const init = prop.getInitializer();
      if (!init) {
        return { skipReason: `Missing initializer in "where" requires manual review` };
      }
      if (Node.isObjectLiteralExpression(init)) {
        if (!allowOperators) {
          return {
            skipReason: `Filter operators in "where.${name}" are not supported in unique lookups`,
          };
        }
        const res = buildFieldOperatorChains(name, init, paramName);
        if ('skipReason' in res) return res;
        opChains.push(...res.chains);
        continue;
      }
      if (Node.isArrayLiteralExpression(init)) {
        return {
          skipReason: `Array filter in "where.${name}" requires manual review`,
        };
      }
      if (
        Node.isPropertyAccessExpression(init) ||
        Node.isElementAccessExpression(init) ||
        (Node.isCallExpression(init) && !isSafePrimitiveCall(init))
      ) {
        return {
          skipReason: `Dynamic expression in "where.${name}" may hold filter operators and requires manual review`,
        };
      }
      eqFields.push(`${name}: ${init.getText()}`);
      continue;
    }
    return { skipReason: `Unsupported syntax in "where" requires manual review` };
  }

  const chains: string[] = [];
  if (eqFields.length > 0) {
    const method = allowOperators ? 'where' : 'whereUnique';
    chains.push(`.${method}({ ${eqFields.join(', ')} })`);
  } else if (!allowOperators) {
    chains.push(`.whereUnique({})`);
  }
  chains.push(...opChains);

  return { chains };
}

const PRIMITIVE_CONVERSION_CALLEES = new Set([
  'Number',
  'String',
  'Boolean',
  'parseInt',
  'parseFloat',
]);

function isSafePrimitiveCall(node: Node): boolean {
  if (!Node.isCallExpression(node)) return false;
  const expr = node.getExpression();
  return Node.isIdentifier(expr) && PRIMITIVE_CONVERSION_CALLEES.has(expr.getText());
}

function formatProjectionChain(
  optionName: 'select' | 'include',
  fields: string[],
  relationFields?: Set<string>,
): string {
  if (optionName === 'select' && relationFields && relationFields.size > 0) {
    const scalar: string[] = [];
    const relations: string[] = [];
    for (const rawQuoted of fields) {
      const name = JSON.parse(rawQuoted) as string;
      if (relationFields.has(name)) {
        relations.push(rawQuoted);
      } else {
        scalar.push(rawQuoted);
      }
    }
    const chains: string[] = [];
    if (scalar.length > 0) chains.push(`.select(${scalar.join(', ')})`);
    if (relations.length > 0) chains.push(`.include(${relations.join(', ')})`);
    return chains.join('');
  }
  return `.${optionName}(${fields.join(', ')})`;
}

function buildProjectionChains(
  options: Map<string, { node: Node; valueText: string }>,
  relationFields?: Set<string>,
): { chains: string[] } | { skipReason: string } {
  const chains: string[] = [];
  for (const key of ['select', 'include'] as const) {
    const opt = options.get(key);
    if (!opt) continue;
    const res = extractSimpleTrueFields(opt.node, key);
    if ('skipReason' in res) return res;
    chains.push(formatProjectionChain(key, res.fields, relationFields));
  }
  return { chains };
}

function isInsideClientTransaction(node: Node, clientName: string, root: Node): boolean {
  if (node === root) return false;
  let current = node.getParent();
  while (current && current !== root) {
    if (Node.isCallExpression(current)) {
      const expr = current.getExpression();
      if (
        Node.isPropertyAccessExpression(expr) &&
        expr.getName() === '$transaction' &&
        normalizeExprText(expr.getExpression().getText()) === clientName
      ) {
        return true;
      }
    }
    current = current.getParent();
  }
  return false;
}

function extractSimpleTrueFields(
  expr: Node,
  optionName: 'select' | 'include',
): { fields: string[] } | { skipReason: string } {
  if (!Node.isObjectLiteralExpression(expr)) {
    return { skipReason: `Non-literal "${optionName}" option requires manual review` };
  }

  const fields: string[] = [];
  for (const prop of expr.getProperties()) {
    if (Node.isSpreadAssignment(prop) || !Node.isPropertyAssignment(prop)) {
      return { skipReason: `Complex "${optionName}" property requires manual review` };
    }
    const nameNode = prop.getNameNode();
    if (Node.isComputedPropertyName(nameNode)) {
      return { skipReason: `Computed property in "${optionName}" requires manual review` };
    }
    const init = prop.getInitializer();
    if (!init || !Node.isTrueLiteral(init)) {
      return {
        skipReason: `Nested or non-boolean "${optionName}" field "${prop.getName()}" requires manual review`,
      };
    }
    fields.push(JSON.stringify(prop.getName()));
  }

  if (fields.length === 0) {
    return { skipReason: `Empty "${optionName}" object requires manual review` };
  }

  return { fields };
}

function extractSingleOrderBy(
  expr: Node,
  paramName: string,
): { field: string; callText: string } | { skipReason: string } {
  if (!Node.isObjectLiteralExpression(expr)) {
    return { skipReason: `Non-literal "orderBy" option requires manual review` };
  }

  const props = expr.getProperties();
  if (props.length !== 1) {
    return { skipReason: `Multi-key or empty "orderBy" requires manual review` };
  }

  const prop = props[0]!;
  if (!Node.isPropertyAssignment(prop) || Node.isComputedPropertyName(prop.getNameNode())) {
    return { skipReason: `Unsupported "orderBy" syntax requires manual review` };
  }

  const field = prop.getName();
  const init = prop.getInitializer();
  if (!init || !Node.isStringLiteral(init)) {
    return { skipReason: `Nested or dynamic "orderBy" for "${field}" requires manual review` };
  }

  const dir = init.getLiteralValue();
  if (dir !== 'asc' && dir !== 'desc') {
    return { skipReason: `Unsupported "orderBy" direction "${dir}" requires manual review` };
  }

  return {
    field,
    callText: `.orderBy((${paramName}) => ${paramName}.${field}.${dir}())`,
  };
}

function extractDistinctFields(
  expr: Node,
  paramName: string,
  orderByField?: string,
): { callText: string } | { skipReason: string } {
  if (!Node.isArrayLiteralExpression(expr)) {
    return { skipReason: `Non-array "distinct" option requires manual review` };
  }

  const elements = expr.getElements();
  if (elements.length === 0) {
    return { skipReason: `Empty "distinct" array requires manual review` };
  }

  const fieldNames: string[] = [];
  for (const el of elements) {
    if (!Node.isStringLiteral(el)) {
      return { skipReason: `Dynamic "distinct" element requires manual review` };
    }
    fieldNames.push(el.getLiteralValue());
  }

  if (!orderByField || orderByField !== fieldNames[0]) {
    return {
      skipReason: `Prisma 8 "distinctOn" requires a matching leading "orderBy" on "${fieldNames[0]}"`,
    };
  }

  const members = fieldNames.map((f) => `${paramName}.${f}`);
  return { callText: `.distinctOn((${paramName}) => [${members.join(', ')}])` };
}

function formatObjectField(key: string, opt: ExtractedOption): string {
  return opt.isShorthand && opt.valueText === key ? key : `${key}: ${opt.valueText}`;
}

function pickSafeParamName(modelName: string, scopeNode: Node): string {
  const base = modelName.charAt(0).toLowerCase() || 'm';
  const used = new Set(
    scopeNode.getDescendantsOfKind(SyntaxKind.Identifier).map((id) => id.getText()),
  );
  const candidates = [base, `_${base}`, 'row', 'item', 'record'];
  for (const candidate of candidates) {
    if (!used.has(candidate)) return candidate;
  }
  let n = 1;
  while (used.has(`${base}${n}`)) {
    n += 1;
  }
  return `${base}${n}`;
}

function hasInternalComments(node: Node): boolean {
  for (const d of node.getDescendants()) {
    if (d.getLeadingCommentRanges().length > 0 || d.getTrailingCommentRanges().length > 0) {
      return true;
    }
  }
  return false;
}

function isNegativeExpression(node: Node): boolean {
  if (Node.isPrefixUnaryExpression(node) && node.getOperatorToken() === SyntaxKind.MinusToken) {
    return true;
  }
  return Node.isNumericLiteral(node) && Number(node.getLiteralValue()) < 0;
}

const NESTED_WRITE_OR_ATOMIC_KEYS = new Set([
  'create',
  'createMany',
  'connect',
  'connectOrCreate',
  'set',
  'disconnect',
  'update',
  'upsert',
  'delete',
  'deleteMany',
  'updateMany',
  'increment',
  'decrement',
  'multiply',
  'divide',
  'push',
]);

function validateMutationData(node: Node, context: string): string | undefined {
  if (Node.isArrayLiteralExpression(node)) {
    for (const el of node.getElements()) {
      const err = validateMutationData(el, context);
      if (err) return err;
    }
    return undefined;
  }
  if (!Node.isObjectLiteralExpression(node)) {
    return undefined;
  }
  for (const prop of node.getProperties()) {
    if (!Node.isPropertyAssignment(prop) || Node.isComputedPropertyName(prop.getNameNode())) {
      continue;
    }
    const init = prop.getInitializer();
    if (!init || !Node.isObjectLiteralExpression(init)) continue;
    for (const nestedProp of init.getProperties()) {
      if (!Node.isPropertyAssignment(nestedProp) && !Node.isShorthandPropertyAssignment(nestedProp)) {
        continue;
      }
      const nestedName = nestedProp.getName();
      if (NESTED_WRITE_OR_ATOMIC_KEYS.has(nestedName)) {
        return `Nested relation write or atomic operator "${nestedName}" in "${context}.${prop.getName()}" requires manual review`;
      }
    }
  }
  return undefined;
}

function isNullishOrFallbackExpression(node: Node): boolean {
  if (Node.isNullLiteral(node) || Node.isVoidExpression(node)) return true;
  if (Node.isIdentifier(node) && node.getText() === 'undefined') return true;
  if (Node.isBinaryExpression(node)) {
    const op = node.getOperatorToken().getKind();
    if (op === SyntaxKind.BarBarToken || op === SyntaxKind.QuestionQuestionToken) {
      return isNullishOrFallbackExpression(node.getRight());
    }
  }
  if (Node.isConditionalExpression(node)) {
    return (
      isNullishOrFallbackExpression(node.getWhenTrue()) ||
      isNullishOrFallbackExpression(node.getWhenFalse())
    );
  }
  return false;
}

function validateUniqueWhere(methodName: string, whereNode: Node): string | undefined {
  if (!Node.isObjectLiteralExpression(whereNode) || whereNode.getProperties().length !== 1) {
    return `Method "${methodName}" with multiple or non-literal "where" fields requires manual review (Prisma 8 whereUnique() only accepts a single unique constraint)`;
  }
  const uniqueProp = whereNode.getProperties()[0]!;
  if (Node.isPropertyAssignment(uniqueProp)) {
    const init = uniqueProp.getInitializer();
    if (init && isNullishOrFallbackExpression(init)) {
      return `Method "${methodName}" with nullable/undefined "where.${uniqueProp.getName()}" requires manual review (Prisma 8 whereUnique() throws ORM.ARGUMENT_INVALID on null/undefined)`;
    }
  }
  return undefined;
}

function buildReplacement(
  base: string,
  modelName: string,
  methodName: string,
  args: Node[],
  relationFields?: Set<string>,
  target: PrismaTarget = 'rc.28',
  orThrow = false,
): { replacement: string; note?: string; wrappedWithOrThrow?: boolean } | { skipReason: string } {
  if (args.length > 1) {
    return { skipReason: `Expected at most 1 argument for "${methodName}", got ${args.length}` };
  }

  if (args.length === 0) {
    if (methodName === 'findMany') return { replacement: `${base}.all()` };
    if (methodName === 'findFirst') return { replacement: `${base}.first()` };
    if (methodName === 'findFirstOrThrow') return { replacement: `${base}.firstOrThrow()` };
    if (methodName === 'count') {
      return { replacement: `${base}.aggregate((agg) => ({ total: agg.count() })).then((r) => r.total)` };
    }
    if (methodName === 'deleteMany') {
      return {
        skipReason: `Method "deleteMany" without "where" requires manual review (Prisma 8 deleteAndCount() requires .where())`,
      };
    }
    return { skipReason: `Method "${methodName}" called without arguments requires manual review` };
  }

  const arg = args[0]!;
  if (!Node.isObjectLiteralExpression(arg)) {
    return { skipReason: `Non-literal options argument in "${methodName}" cannot be safely transformed` };
  }

  if (hasInternalComments(arg)) {
    return {
      skipReason: `Query options in "${methodName}" contain comments that would be stripped; requires manual review`,
    };
  }

  const extracted = extractObjectOptions(arg);
  if ('error' in extracted) {
    return { skipReason: extracted.error };
  }
  const { options } = extracted;
  const paramName = pickSafeParamName(modelName, arg);

  if (READ_METHODS.has(methodName)) {
    const allowed = new Set<string>(READ_OPTION_ORDER);
    for (const key of options.keys()) {
      if (!allowed.has(key)) {
        return { skipReason: `Unsupported option "${key}" in "${methodName}"` };
      }
    }

    const isUnique = methodName === 'findUnique' || methodName === 'findUniqueOrThrow';
    if (isUnique && !options.has('where')) {
      return { skipReason: `Method "${methodName}" without "where" requires manual review` };
    }

    const whereOpt = options.get('where');
    const whereChains: string[] = [];
    if (whereOpt) {
      if (isUnique) {
        const uniqueErr = validateUniqueWhere(methodName, whereOpt.node);
        if (uniqueErr) {
          return { skipReason: uniqueErr };
        }
      }
      const res = buildWhereChains(whereOpt.node, paramName, !isUnique);
      if ('skipReason' in res) return res;
      whereChains.push(...res.chains);
    }

    const parts: string[] = [base];
    let orderByField: string | undefined;

    for (const key of READ_OPTION_ORDER) {
      const opt = options.get(key);
      if (!opt) continue;

      if (key === 'where') {
        parts.push(...whereChains);
      } else if (key === 'select' || key === 'include') {
        const res = extractSimpleTrueFields(opt.node, key);
        if ('skipReason' in res) return res;
        parts.push(formatProjectionChain(key, res.fields, relationFields));
      } else if (key === 'orderBy') {
        const res = extractSingleOrderBy(opt.node, paramName);
        if ('skipReason' in res) return res;
        orderByField = res.field;
        parts.push(res.callText);
      } else if (key === 'distinct') {
        const res = extractDistinctFields(opt.node, paramName, orderByField);
        if ('skipReason' in res) return res;
        parts.push(res.callText);
      } else if (key === 'take') {
        if (isNegativeExpression(opt.node)) {
          return {
            skipReason: `Negative "take" is not supported by Prisma 8 limit() and requires manual review`,
          };
        }
        parts.push(`.limit(${opt.valueText})`);
      } else if (key === 'skip') {
        if (isNegativeExpression(opt.node)) {
          return {
            skipReason: `Negative "skip" is not supported by Prisma 8 offset() and requires manual review`,
          };
        }
        parts.push(`.offset(${opt.valueText})`);
      }
    }

    let terminal = '.all()';
    if (methodName === 'findFirst' || methodName === 'findUnique') {
      terminal = '.first()';
    } else if (methodName === 'findFirstOrThrow' || methodName === 'findUniqueOrThrow') {
      terminal = '.firstOrThrow()';
    }
    parts.push(terminal);
    return { replacement: parts.join('') };
  }

  if (methodName === 'create') {
    for (const key of options.keys()) {
      if (key !== 'data' && key !== 'select' && key !== 'include') {
        return { skipReason: `Option "${key}" in "create" requires manual review` };
      }
    }
    const data = options.get('data');
    if (!data) {
      return { skipReason: `Method "create" without "data" requires manual review` };
    }
    const dataErr = validateMutationData(data.node, 'data');
    if (dataErr) return { skipReason: dataErr };
    const proj = buildProjectionChains(options, relationFields);
    if ('skipReason' in proj) return proj;
    return { replacement: `${base}${proj.chains.join('')}.create(${data.valueText})` };
  }

  if (methodName === 'createMany') {
    for (const key of options.keys()) {
      if (key !== 'data') {
        return { skipReason: `Option "${key}" in "createMany" requires manual review` };
      }
    }
    const data = options.get('data');
    if (!data) {
      return { skipReason: `Method "createMany" without "data" requires manual review` };
    }
    const dataErr = validateMutationData(data.node, 'data');
    if (dataErr) return { skipReason: dataErr };
    return { replacement: `${base}.createAndCount(${data.valueText}).then((count) => ({ count }))` };
  }

  if (methodName === 'update' || methodName === 'updateMany') {
    for (const key of options.keys()) {
      const allowed =
        methodName === 'update'
          ? key === 'where' || key === 'data' || key === 'select' || key === 'include'
          : key === 'where' || key === 'data';
      if (!allowed) {
        return { skipReason: `Option "${key}" in "${methodName}" requires manual review` };
      }
    }
    const where = options.get('where');
    const data = options.get('data');
    if (!data || !where) {
      return {
        skipReason:
          methodName === 'update'
            ? `Method "update" requires both "where" and "data"`
            : `Method "updateMany" without "where" requires manual review (Prisma 8 updateAndCount() requires .where())`,
      };
    }
    const dataErr = validateMutationData(data.node, 'data');
    if (dataErr) return { skipReason: dataErr };
    const res = buildWhereChains(where.node, paramName, true);
    if ('skipReason' in res) return res;
    const whereChain = res.chains.join('');
    if (methodName === 'updateMany' && whereChain === '') {
      return {
        skipReason: `Method "updateMany" with empty "where" requires manual review (Prisma 8 updateAndCount() requires .where())`,
      };
    }
    const proj = buildProjectionChains(options, relationFields);
    if ('skipReason' in proj) return proj;
    if (methodName === 'updateMany') {
      return {
        replacement: `${base}${whereChain}.updateAndCount(${data.valueText}).then((count) => ({ count }))`,
      };
    }
    const singleUpdateMethod = target === '8.0.1-dev' ? 'updateFirst' : 'update';
    const rawUpdateExpr = `${base}${whereChain}${proj.chains.join('')}.${singleUpdateMethod}(${data.valueText})`;
    if (orThrow) {
      return {
        replacement: `orThrow(${rawUpdateExpr})`,
        note: `Wrapped ${singleUpdateMethod}() with orThrow(); throws NotFoundError instead of Prisma 7 P2025`,
        wrappedWithOrThrow: true,
      };
    }
    return {
      replacement: rawUpdateExpr,
      note: `Prisma 8 returns null instead of throwing P2025 on ${singleUpdateMethod}(); check error handling`,
    };
  }

  if (methodName === 'delete' || methodName === 'deleteMany') {
    for (const key of options.keys()) {
      const allowed =
        methodName === 'delete'
          ? key === 'where' || key === 'select' || key === 'include'
          : key === 'where';
      if (!allowed) {
        return { skipReason: `Option "${key}" in "${methodName}" requires manual review` };
      }
    }
    const where = options.get('where');
    if (!where) {
      return {
        skipReason:
          methodName === 'delete'
            ? `Method "delete" requires "where"`
            : `Method "deleteMany" without "where" requires manual review (Prisma 8 deleteAndCount() requires .where())`,
      };
    }
    const res = buildWhereChains(where.node, paramName, true);
    if ('skipReason' in res) return res;
    const whereChain = res.chains.join('');
    if (methodName === 'deleteMany' && whereChain === '') {
      return {
        skipReason: `Method "deleteMany" with empty "where" requires manual review (Prisma 8 deleteAndCount() requires .where())`,
      };
    }
    const proj = buildProjectionChains(options, relationFields);
    if ('skipReason' in proj) return proj;
    if (methodName === 'deleteMany') {
      return {
        replacement: `${base}${whereChain}.deleteAndCount().then((count) => ({ count }))`,
      };
    }
    const singleDeleteMethod = target === '8.0.1-dev' ? 'deleteFirst' : 'delete';
    const rawDeleteExpr = `${base}${whereChain}${proj.chains.join('')}.${singleDeleteMethod}()`;
    if (orThrow) {
      return {
        replacement: `orThrow(${rawDeleteExpr})`,
        note: `Wrapped ${singleDeleteMethod}() with orThrow(); throws NotFoundError instead of Prisma 7 P2025`,
        wrappedWithOrThrow: true,
      };
    }
    return {
      replacement: rawDeleteExpr,
      note: `Prisma 8 returns null instead of throwing P2025 on ${singleDeleteMethod}(); check error handling`,
    };
  }

  if (methodName === 'count') {
    for (const key of options.keys()) {
      if (key !== 'where') {
        return { skipReason: `Option "${key}" in "count" requires manual review` };
      }
    }
    const where = options.get('where');
    let whereChain = '';
    if (where) {
      const res = buildWhereChains(where.node, paramName, true);
      if ('skipReason' in res) return res;
      whereChain = res.chains.join('');
    }
    return {
      replacement: `${base}${whereChain}.aggregate((agg) => ({ total: agg.count() })).then((r) => r.total)`,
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
    const uniqueErr = validateUniqueWhere('upsert', where.node);
    if (uniqueErr) {
      return { skipReason: uniqueErr };
    }
    const upsertWhereRes = buildWhereChains(where.node, paramName, false);
    if ('skipReason' in upsertWhereRes) {
      return { skipReason: upsertWhereRes.skipReason };
    }
    const createErr = validateMutationData(create.node, 'create');
    if (createErr) return { skipReason: createErr };
    const updateErr = validateMutationData(update.node, 'update');
    if (updateErr) return { skipReason: updateErr };
    return {
      replacement: `${base}.upsert({ conflictOn: ${where.valueText}, ${formatObjectField('create', create)}, ${formatObjectField('update', update)} })`,
    };
  }

  return { skipReason: `Unsupported method "${methodName}"` };
}

function unwrapExpression(node: Node): Node {
  let current = node;
  while (
    Node.isParenthesizedExpression(current) ||
    Node.isAsExpression(current) ||
    Node.isTypeAssertion(current) ||
    Node.isNonNullExpression(current)
  ) {
    current = current.getExpression();
  }
  return current;
}

function isCodePropertyAccess(node: Node): boolean {
  const cur = unwrapExpression(node);
  if (Node.isPropertyAccessExpression(cur) && cur.getName() === 'code') {
    return true;
  }
  if (Node.isElementAccessExpression(cur)) {
    const arg = cur.getArgumentExpression();
    return Boolean(arg && Node.isStringLiteral(arg) && arg.getLiteralValue() === 'code');
  }
  return false;
}

function isLegacyPrismaErrorCodeLiteral(node: Node): boolean {
  const cur = unwrapExpression(node);
  return (
    (Node.isStringLiteral(cur) || Node.isNoSubstitutionTemplateLiteral(cur)) &&
    LEGACY_PRISMA_ERROR_CODE_RE.test(cur.getLiteralValue())
  );
}

function isLegacyPrismaErrorClassRef(node: Node): boolean {
  const cur = unwrapExpression(node);
  if (Node.isIdentifier(cur)) {
    return LEGACY_PRISMA_ERROR_CLASSES.has(cur.getText());
  }
  if (Node.isPropertyAccessExpression(cur)) {
    return LEGACY_PRISMA_ERROR_CLASSES.has(cur.getName());
  }
  return false;
}

function findLegacyPrismaErrorNodes(root: Node): Node[] {
  const matches: Node[] = [];

  for (const bin of root.getDescendantsOfKind(SyntaxKind.BinaryExpression)) {
    const op = bin.getOperatorToken().getKind();
    const left = bin.getLeft();
    const right = bin.getRight();

    if (
      op === SyntaxKind.EqualsEqualsEqualsToken ||
      op === SyntaxKind.ExclamationEqualsEqualsToken ||
      op === SyntaxKind.EqualsEqualsToken ||
      op === SyntaxKind.ExclamationEqualsToken
    ) {
      if (
        (isCodePropertyAccess(left) && isLegacyPrismaErrorCodeLiteral(right)) ||
        (isCodePropertyAccess(right) && isLegacyPrismaErrorCodeLiteral(left))
      ) {
        matches.push(bin);
      }
      continue;
    }

    if (op === SyntaxKind.InstanceOfKeyword && isLegacyPrismaErrorClassRef(right)) {
      matches.push(bin);
    }
  }

  for (const call of root.getDescendantsOfKind(SyntaxKind.CallExpression)) {
    const callee = call.getExpression();
    if (!Node.isPropertyAccessExpression(callee) || callee.getName() !== 'includes') continue;
    const args = call.getArguments();
    if (args.length !== 1 || !isCodePropertyAccess(args[0]!)) continue;
    const target = unwrapExpression(callee.getExpression());
    if (
      Node.isArrayLiteralExpression(target) &&
      target.getElements().some((el) => isLegacyPrismaErrorCodeLiteral(el))
    ) {
      matches.push(call);
    }
  }

  for (const sw of root.getDescendantsOfKind(SyntaxKind.SwitchStatement)) {
    if (!isCodePropertyAccess(sw.getExpression())) continue;
    for (const clause of sw.getClauses()) {
      if (Node.isCaseClause(clause) && isLegacyPrismaErrorCodeLiteral(clause.getExpression())) {
        matches.push(clause);
      }
    }
  }

  if (Node.isSourceFile(root)) {
    for (const imp of root.getImportDeclarations()) {
      const spec = imp.getModuleSpecifierValue();
      if (spec !== '@prisma/client' && !spec.startsWith('@prisma/client/runtime/')) {
        continue;
      }
      if (imp.getNamedImports().some((ni) => LEGACY_PRISMA_ERROR_CLASSES.has(ni.getName()))) {
        matches.push(imp);
      }
    }
  }

  return matches;
}

function findTopLevelSymbol(sourceFile: SourceFile, name: string): Node | undefined {
  for (const stmt of sourceFile.getStatements()) {
    if (Node.isFunctionDeclaration(stmt) && stmt.getName() === name) return stmt;
    if (Node.isClassDeclaration(stmt) && stmt.getName() === name) return stmt;
    if (Node.isVariableStatement(stmt)) {
      for (const decl of stmt.getDeclarationList().getDeclarations()) {
        if (decl.getName() === name) return decl;
      }
    }
    if (Node.isImportDeclaration(stmt)) {
      if (stmt.getDefaultImport()?.getText() === name) return stmt;
      for (const ni of stmt.getNamedImports()) {
        const localName = ni.getAliasNode()?.getText() ?? ni.getName();
        if (localName === name) return stmt;
      }
    }
  }
  return undefined;
}

function isGeneratedOrThrowHelper(
  existingOrThrow: Node | undefined,
  existingNotFoundError: Node | undefined,
): boolean {
  if (!existingOrThrow || !Node.isFunctionDeclaration(existingOrThrow)) return false;
  if (!existingNotFoundError || !Node.isClassDeclaration(existingNotFoundError)) return false;
  const body = existingOrThrow.getBody()?.getText() ?? '';
  return body.includes('if (row === null) throw new NotFoundError(message);');
}

function findHelperInsertIndex(sourceFile: SourceFile): number {
  const imports = sourceFile.getImportDeclarations();
  if (imports.length > 0) {
    return imports[imports.length - 1]!.getChildIndex() + 1;
  }
  const statements = sourceFile.getStatements();
  let insertIdx = 0;
  for (const stmt of statements) {
    if (Node.isExpressionStatement(stmt)) {
      const expr = stmt.getExpression();
      if (Node.isStringLiteral(expr)) {
        insertIdx += 1;
        continue;
      }
    }
    break;
  }
  return insertIdx;
}

function recordEnclosingTryWrites(call: CallExpression, tryWrites: TryStatement[]): void {
  let cur: Node | undefined = call;
  while (cur) {
    const parent = cur.getParent();
    if (!parent) break;
    if (Node.isTryStatement(parent) && parent.getTryBlock() === cur) {
      tryWrites.push(parent);
    }
    cur = parent;
  }
}

interface ScopeTransformResult {
  transformedCount: number;
  orThrowWrappedCount: number;
  sawSingleRowUpdateOrDelete: boolean;
  unwrappedSingleRowUpdateOrDeleteCount: number;
  writeCount: number;
}

function transformScopeCalls(
  root: Node,
  sourceFile: SourceFile,
  options: Required<Pick<TransformOptions, 'clientName' | 'ormName' | 'schemaName' | 'target' | 'orThrow'>> & {
    models?: Map<string, ModelSchemaInfo>;
  },
  manualReview: ManualReviewItem[],
  rewrittenWriteTryStmts: TryStatement[],
): ScopeTransformResult {
  const clientName = normalizeExprText(options.clientName);
  const { ormName, schemaName: defaultSchema, target, orThrow, models } = options;

  let transformedCount = 0;
  let orThrowWrappedCount = 0;
  let sawSingleRowUpdateOrDelete = false;
  let unwrappedSingleRowUpdateOrDeleteCount = 0;
  let writeCount = 0;

  // Flag tagged-template raw SQL calls (e.g. prisma.$executeRaw`...`, tx.$queryRaw`...`)
  const taggedTemplates = [
    ...(Node.isTaggedTemplateExpression(root) ? [root] : []),
    ...root.getDescendantsOfKind(SyntaxKind.TaggedTemplateExpression),
  ];
  for (const tpl of taggedTemplates) {
    if (isInsideClientTransaction(tpl, clientName, root)) continue;
    const tag = tpl.getTag();
    if (!Node.isPropertyAccessExpression(tag)) continue;
    const tagReceiver = normalizeExprText(tag.getExpression().getText());
    const tagMethod = tag.getName();
    if (tagReceiver === clientName && CLIENT_SPECIAL_METHODS.has(tagMethod)) {
      const { line, column } = sourceFile.getLineAndColumnAtPos(tpl.getStart());
      manualReview.push({
        filePath: sourceFile.getFilePath(),
        line,
        column,
        reason: `Client method "${tagMethod}" requires manual migration`,
        snippet: getSnippet(tpl),
      });
    }
  }

  const calls = [
    ...(Node.isCallExpression(root) ? [root] : []),
    ...root.getDescendantsOfKind(SyntaxKind.CallExpression),
  ];

  for (let i = calls.length - 1; i >= 0; i--) {
    const call = calls[i];
    if (!call || call.wasForgotten()) continue;
    if (isInsideClientTransaction(call, clientName, root)) continue;

    const expr = call.getExpression();
    if (!Node.isPropertyAccessExpression(expr)) continue;

    const methodName = expr.getName();
    const receiver = expr.getExpression();
    const receiverText = normalizeExprText(receiver.getText());

    // Case 1: $transaction
    if (receiverText === clientName && methodName === '$transaction') {
      const args = call.getArguments();
      const firstArg = args[0];
      if (
        args.length === 1 &&
        firstArg &&
        (Node.isArrowFunction(firstArg) || Node.isFunctionExpression(firstArg))
      ) {
        const firstParam = firstArg.getParameters()[0];
        const nameNode = firstParam?.getNameNode();
        const txParam =
          firstParam && !firstParam.isRestParameter() && nameNode && Node.isIdentifier(nameNode)
            ? nameNode.getText()
            : undefined;

        if (!txParam) {
          const { line, column } = sourceFile.getLineAndColumnAtPos(call.getStart());
          manualReview.push({
            filePath: sourceFile.getFilePath(),
            line,
            column,
            reason: `Destructured or unsupported "$transaction" callback parameter requires manual migration`,
            snippet: getSnippet(call),
          });
          continue;
        }

        const body = firstArg.getBody();
        const bodySnapshot = body.getText();
        const reviewStart = manualReview.length;
        const writeStart = rewrittenWriteTryStmts.length;
        const innerRes = transformScopeCalls(
          body,
          sourceFile,
          {
            clientName: txParam,
            ormName: `${txParam}.orm`,
            schemaName: defaultSchema,
            target,
            orThrow,
            models,
          },
          manualReview,
          rewrittenWriteTryStmts,
        );

        const innerSkips = manualReview.slice(reviewStart).filter((m) => m.kind !== 'note');
        if (innerSkips.length > 0) {
          const firstInnerReason = innerSkips[0]?.reason ?? 'Unsupported inner query';
          manualReview.length = reviewStart;
          rewrittenWriteTryStmts.length = writeStart;
          body.replaceWithText(bodySnapshot);
          const { line, column } = sourceFile.getLineAndColumnAtPos(call.getStart());
          manualReview.push({
            filePath: sourceFile.getFilePath(),
            line,
            column,
            reason: `Transaction left unchanged to avoid partial migration: ${firstInnerReason}`,
            snippet: getSnippet(call),
          });
          continue;
        }

        transformedCount += innerRes.transformedCount;
        orThrowWrappedCount += innerRes.orThrowWrappedCount;
        if (innerRes.sawSingleRowUpdateOrDelete) sawSingleRowUpdateOrDelete = true;
        if (innerRes.writeCount > 0) writeCount += innerRes.writeCount;
        unwrappedSingleRowUpdateOrDeleteCount += innerRes.unwrappedSingleRowUpdateOrDeleteCount;
        if (innerRes.writeCount >= 2 && innerRes.unwrappedSingleRowUpdateOrDeleteCount > 0) {
          const { line, column } = sourceFile.getLineAndColumnAtPos(call.getStart());
          manualReview.push({
            filePath: sourceFile.getFilePath(),
            line,
            column,
            reason: `Transaction contains ${innerRes.writeCount} writes including ${innerRes.unwrappedSingleRowUpdateOrDeleteCount} single-row update/delete returning null; earlier writes may silently commit if no row matches (re-run with --or-throw to roll back inside the transaction)`,
            snippet: getSnippet(call),
          });
        }
        expr.replaceWithText(`${getDbRoot(ormName)}.transaction`);
        transformedCount += 1;
        continue;
      }

      const { line, column } = sourceFile.getLineAndColumnAtPos(call.getStart());
      manualReview.push({
        filePath: sourceFile.getFilePath(),
        line,
        column,
        reason: `Non-callback "$transaction" requires manual migration to db.transaction(async (tx) => ...)`,
        snippet: getSnippet(call),
      });
      continue;
    }

    // Case 2: Other client-level special methods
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

    // Case 3: Model-level method, e.g. prisma.user.findMany(...)
    if (!Node.isPropertyAccessExpression(receiver)) continue;
    const modelAccess: PropertyAccessExpression = receiver;
    const clientExpr = modelAccess.getExpression();
    if (normalizeExprText(clientExpr.getText()) !== clientName) continue;

    const delegateName = modelAccess.getName();
    const { line, column } = sourceFile.getLineAndColumnAtPos(call.getStart());

    if (expr.hasQuestionDotToken() || modelAccess.hasQuestionDotToken()) {
      manualReview.push({
        filePath: sourceFile.getFilePath(),
        line,
        column,
        reason: `Optional chaining on "${clientName}.${delegateName}.${methodName}" requires manual review`,
        snippet: getSnippet(call),
      });
      continue;
    }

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

    const result = buildReplacement(
      base,
      modelName,
      methodName,
      call.getArguments(),
      modelInfo?.relationFields,
      target,
      orThrow,
    );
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

    if (methodName === 'update' || methodName === 'delete') {
      sawSingleRowUpdateOrDelete = true;
      if (!result.wrappedWithOrThrow) {
        unwrappedSingleRowUpdateOrDeleteCount += 1;
      }
    }
    if (result.wrappedWithOrThrow) {
      orThrowWrappedCount += 1;
    }
    if (WRITE_METHODS.has(methodName)) {
      writeCount += 1;
      recordEnclosingTryWrites(call, rewrittenWriteTryStmts);
    }

    if (result.note) {
      manualReview.push({
        filePath: sourceFile.getFilePath(),
        line,
        column,
        reason: result.note,
        snippet: getSnippet(call),
        kind: 'note',
      });
    }

    call.replaceWithText(result.replacement);
    transformedCount += 1;
  }

  return {
    transformedCount,
    orThrowWrappedCount,
    sawSingleRowUpdateOrDelete,
    unwrappedSingleRowUpdateOrDeleteCount,
    writeCount,
  };
}

/**
 * Transform a `ts-morph` SourceFile in-place from Prisma 7 to Prisma 8 queries.
 */
export function transformSourceFile(
  sourceFile: SourceFile,
  options: TransformOptions = {},
): TransformResult {
  const manualReview: ManualReviewItem[] = [];
  const rewrittenWriteTryStmts: TryStatement[] = [];
  const wantOrThrow = options.orThrow ?? false;
  const existingOrThrow = wantOrThrow ? findTopLevelSymbol(sourceFile, 'orThrow') : undefined;
  const existingNotFoundError = wantOrThrow
    ? findTopLevelSymbol(sourceFile, 'NotFoundError')
    : undefined;
  const hasOurHelper = isGeneratedOrThrowHelper(existingOrThrow, existingNotFoundError);
  const conflictingSymbol =
    !hasOurHelper && wantOrThrow ? existingOrThrow ?? existingNotFoundError : undefined;
  const conflictingSymbolName = existingOrThrow
    ? 'orThrow'
    : existingNotFoundError
      ? 'NotFoundError'
      : undefined;
  const effectiveOrThrow = wantOrThrow && (!conflictingSymbol || hasOurHelper);

  const scopeRes = transformScopeCalls(
    sourceFile,
    sourceFile,
    {
      clientName: options.clientName ?? 'prisma',
      ormName: options.ormName ?? 'db.orm',
      schemaName: options.schemaName ?? 'public',
      target: options.target ?? 'rc.28',
      orThrow: effectiveOrThrow,
      models: options.models,
    },
    manualReview,
    rewrittenWriteTryStmts,
  );

  if (conflictingSymbol && conflictingSymbolName && scopeRes.sawSingleRowUpdateOrDelete) {
    const { line, column } = sourceFile.getLineAndColumnAtPos(conflictingSymbol.getStart());
    manualReview.push({
      filePath: sourceFile.getFilePath(),
      line,
      column,
      reason: `Existing top-level "${conflictingSymbolName}" conflicts with --or-throw helper; skipped orThrow() wrapping in this file`,
      snippet: getSnippet(conflictingSymbol),
    });
  }

  for (const node of findLegacyPrismaErrorNodes(sourceFile)) {
    const { line, column } = sourceFile.getLineAndColumnAtPos(node.getStart());
    manualReview.push({
      filePath: sourceFile.getFilePath(),
      line,
      column,
      reason: LEGACY_PRISMA_ERROR_REASON,
      snippet: getSnippet(node),
    });
  }

  const writeCounts = new Map<TryStatement, number>();
  for (const tryStmt of rewrittenWriteTryStmts) {
    writeCounts.set(tryStmt, (writeCounts.get(tryStmt) ?? 0) + 1);
  }
  for (const [tryStmt, count] of writeCounts) {
    if (count <= 1) continue;
    const catchClause = tryStmt.getCatchClause();
    if (!catchClause || findLegacyPrismaErrorNodes(catchClause).length === 0) continue;
    const { line, column } = sourceFile.getLineAndColumnAtPos(catchClause.getStart());
    manualReview.push({
      filePath: sourceFile.getFilePath(),
      line,
      column,
      reason: `catch block covers ${count} writes; the codemod can't tell which result the not-found branch was meant for`,
      snippet: getSnippet(catchClause),
    });
  }

  if (scopeRes.orThrowWrappedCount > 0 && !hasOurHelper) {
    const insertIdx = findHelperInsertIndex(sourceFile);
    const hasImports = sourceFile.getImportDeclarations().length > 0;
    const prefix = hasImports || insertIdx > 0 ? '\n' : '';
    const suffix = hasImports || insertIdx > 0 ? '' : '\n';
    sourceFile.insertStatements(insertIdx, `${prefix}${OR_THROW_HELPER}${suffix}`);
  }

  manualReview.sort((a, b) => a.line - b.line || a.column - b.column);

  return {
    code: sourceFile.getFullText(),
    changed: scopeRes.transformedCount > 0,
    transformedCount: scopeRes.transformedCount,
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
