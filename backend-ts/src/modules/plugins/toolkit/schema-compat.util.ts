/**
 * 工具 schema 上游兼容归一化。
 *
 * 部分上游对 JSON 函数定义有限制：
 * - 不接受 `anyOf`（zod `z.union()`/`.nullable()` 的产物）→ 折叠成单一形状，null 用 type 数组保留
 * - strict 编译会把 `pattern` 与长度约束求正则交集，可能以 invalid_json_schema 拒绝整个请求
 *   → 丢弃 `pattern`，长度约束（minLength/maxLength 等）保留
 *
 * `oneOf` 保持不变（是否支持由上游决定）。
 * 归一化只影响模型看到的提示，运行时参数校验仍由 zod / MCP 服务端负责。
 */

/** 标量 JSON 类型；object/array 单独归类。 */
const SCALAR_TYPES = new Set(["string", "number", "integer", "boolean"]);

/**
 * 非 schema 结构、按字面值整体拷贝的关键字。
 * 这些值里可能出现 `anyOf` 这样的键名（例如对象字面量），不能当 schema 遍历。
 */
const VALUE_KEYS = new Set([
  "const",
  "default",
  "examples",
  "description",
  "title",
  "enum",
]);

type SchemaNode = Record<string, any>;

/** 分支归类结果。 */
type BranchKind = "object" | "array" | "scalar" | "null" | "unknown";

interface NormalizedBranch {
  kind: BranchKind;
  /** 去掉 null 后的 JSON 类型集合，保留声明顺序。 */
  types: string[];
  /** 分支是否声明了 null（`type: "null"` 或类型数组含 "null"）。 */
  nullable: boolean;
  /** 字面量取值（const 或 enum）；undefined 表示不是字面量分支。 */
  literals?: any[];
  properties?: Record<string, any>;
  required?: string[];
  items?: any;
}

function isSchemaNode(value: unknown): value is SchemaNode {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** 以自有属性写入任意键名，避免 `__proto__` 之类的键污染原型链。 */
function setOwn(target: SchemaNode, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

/** 深拷贝 JSON 字面值，不解释其中的键名。 */
function cloneJsonValue(value: any): any {
  if (Array.isArray(value)) return value.map(cloneJsonValue);
  if (!isSchemaNode(value)) return value;
  const copy: SchemaNode = {};
  for (const [key, child] of Object.entries(value)) {
    setOwn(copy, key, cloneJsonValue(child));
  }
  return copy;
}

function uniqueValues(values: any[]): any[] {
  return [...new Set(values)];
}

/** 读取节点声明的类型，拆出 null 标记。 */
function declaredTypes(node: SchemaNode): { types: string[]; nullable: boolean } {
  const declared = Array.isArray(node.type)
    ? node.type
    : typeof node.type === "string"
      ? [node.type]
      : [];
  const types: string[] = [];
  let nullable = false;
  for (const entry of declared) {
    if (typeof entry !== "string") continue;
    if (entry === "null") {
      nullable = true;
      continue;
    }
    if (!types.includes(entry)) types.push(entry);
  }
  return { types, nullable };
}

/** 从字面量取值推断 JSON 类型（数字一律按 number，避免 integer/number 分裂）。 */
function literalTypesOf(values: any[]): string[] {
  const types: string[] = [];
  for (const value of values) {
    if (value === null) continue;
    const inferred =
      typeof value === "string"
        ? "string"
        : typeof value === "number"
          ? "number"
          : typeof value === "boolean"
            ? "boolean"
            : undefined;
    if (inferred && !types.includes(inferred)) types.push(inferred);
  }
  return types;
}

/** 把单个 anyOf 分支归一化为可合并的形状。 */
function normalizeBranch(node: unknown): NormalizedBranch {
  if (!isSchemaNode(node)) {
    return { kind: "unknown", types: [], nullable: false };
  }

  const { types, nullable: declaredNullable } = declaredTypes(node);

  let literals: any[] | undefined;
  if (Object.prototype.hasOwnProperty.call(node, "const")) {
    literals = [node.const];
  } else if (Array.isArray(node.enum) && node.enum.length > 0) {
    literals = [...node.enum];
  }

  const nonNullLiterals = literals?.filter((value) => value !== null) ?? [];
  const nullable = declaredNullable || (literals !== undefined && nonNullLiterals.length !== literals.length);

  // 类型缺失时从结构或字面量推断。
  const inferred = [...types];
  if (inferred.length === 0 && isSchemaNode(node.properties)) inferred.push("object");
  if (inferred.length === 0 && node.items !== undefined) inferred.push("array");
  if (inferred.length === 0 && literals !== undefined) {
    inferred.push(...literalTypesOf(nonNullLiterals));
  }

  let kind: BranchKind;
  if (inferred.includes("object")) kind = "object";
  else if (inferred.includes("array")) kind = "array";
  else if (inferred.some((type) => SCALAR_TYPES.has(type))) kind = "scalar";
  else if (literals !== undefined && nonNullLiterals.length === 0 && nullable) kind = "null";
  else if (literals !== undefined && nonNullLiterals.length > 0) kind = "scalar";
  else if (inferred.length === 0 && nullable) kind = "null";
  else kind = "unknown";

  return {
    kind,
    types: inferred,
    nullable,
    literals,
    properties: isSchemaNode(node.properties) ? node.properties : undefined,
    required: Array.isArray(node.required) ? node.required.filter((key: unknown) => typeof key === "string") : undefined,
    items: node.items,
  };
}

/** 合并类型集合；nullable 时追加 "null"。 */
function typeValue(types: string[], nullable: boolean): string | string[] | undefined {
  const all = uniqueValues(nullable ? [...types, "null"] : types);
  if (all.length === 0) return undefined;
  return all.length === 1 ? all[0] : all;
}

/** 是否为单值字面量（const 或单值 enum）。 */
function isSingleLiteral(node: unknown): node is SchemaNode {
  if (!isSchemaNode(node)) return false;
  if (Object.prototype.hasOwnProperty.call(node, "const")) return true;
  return Array.isArray(node.enum) && node.enum.length === 1;
}

function literalValuesOf(node: SchemaNode): any[] {
  if (Object.prototype.hasOwnProperty.call(node, "const")) return [node.const];
  return Array.isArray(node.enum) ? [...node.enum] : [];
}

/** 字面量的 JSON 类型，用于判断判别键能否合并 enum。 */
function literalTypeOf(node: SchemaNode): string | undefined {
  if (typeof node.type === "string") return node.type;
  const value = literalValuesOf(node)[0];
  if (value === null) return "null";
  return typeof value === "number" ? "number" : typeof value;
}

function mergeObjects(
  branches: NormalizedBranch[],
  base: SchemaNode,
  nullable: boolean,
): SchemaNode {
  const properties: SchemaNode = {};
  const requiredCandidates: string[][] = [];

  for (const branch of branches) {
    for (const [key, value] of Object.entries(branch.properties ?? {})) {
      if (!Object.prototype.hasOwnProperty.call(properties, key)) {
        setOwn(properties, key, value);
      }
    }
    requiredCandidates.push(branch.required ?? []);
  }

  // 判别键：每个对象分支都声明、且都是同一类型的单值字面量 → 合并成 enum。
  for (const key of Object.keys(properties)) {
    const definitions = branches.map((branch) => branch.properties?.[key]);
    if (definitions.some((definition) => !isSingleLiteral(definition))) continue;
    const literalTypes = uniqueValues(definitions.map((definition) => literalTypeOf(definition)));
    if (literalTypes.length !== 1) continue;
    const values = uniqueValues(
      definitions.flatMap((definition) => literalValuesOf(definition as SchemaNode)),
    );
    const mergedDefinition: SchemaNode = { ...(definitions[0] as SchemaNode), enum: values };
    delete mergedDefinition.const;
    setOwn(properties, key, mergedDefinition);
  }

  const required =
    requiredCandidates.length === 0
      ? []
      : requiredCandidates
          .slice(1)
          .reduce((intersection, current) => intersection.filter((key) => current.includes(key)), requiredCandidates[0] ?? [])
          .filter((key) => Object.prototype.hasOwnProperty.call(properties, key));

  const merged: SchemaNode = { ...base, type: typeValue(["object"], nullable), properties };
  if (required.length > 0) merged.required = required;
  return merged;
}

function mergeArrays(
  branches: NormalizedBranch[],
  base: SchemaNode,
  nullable: boolean,
): SchemaNode {
  const merged: SchemaNode = { ...base, type: typeValue(["array"], nullable) };
  const withItems = branches.find((branch) => branch.items !== undefined);
  if (withItems) merged.items = withItems.items;
  return merged;
}

function mergeScalars(
  branches: NormalizedBranch[],
  base: SchemaNode,
  nullable: boolean,
): SchemaNode {
  const types: string[] = [];
  const literals: any[] = [];
  let everyBranchLiteral = true;

  for (const branch of branches) {
    for (const type of branch.types) {
      if (!types.includes(type)) types.push(type);
    }
    if (branch.literals !== undefined) literals.push(...branch.literals);
    else everyBranchLiteral = false;
  }

  const merged: SchemaNode = { ...base };
  const type = typeValue(types, nullable);
  if (type !== undefined) merged.type = type;
  if (everyBranchLiteral && literals.length > 0) {
    const values = uniqueValues(literals);
    if (nullable && !values.includes(null)) values.push(null);
    merged.enum = values;
  }
  return merged;
}

/**
 * 把一个 `anyOf` 的分支列表折叠成确定性形状。
 *
 * - 空分支/nul 分支不影响主体；null 通过 type 数组保留
 * - 存在对象分支时优先合并对象（properties 并集、required 交集、判别键 enum 合并）
 * - 否则数组分支优先；再否则合并标量（同类型或 type 数组）
 * - 无法归纳时只保留包装层注解，绝不输出 anyOf
 *
 * @param branches 已展平的分支 schema（可能为任意 JSON）
 * @param base 包装节点上已拷贝的非联合关键字（description/default 等）
 */
export function collapseAnyOfBranches(
  branches: unknown[],
  base: SchemaNode = {},
): SchemaNode {
  const normalized = branches.map(normalizeBranch);
  const nullable = normalized.some((branch) => branch.nullable);
  const objects = normalized.filter((branch) => branch.kind === "object");
  const arrays = normalized.filter((branch) => branch.kind === "array");
  const scalars = normalized.filter((branch) => branch.kind === "scalar");

  if (objects.length > 0) return mergeObjects(objects, base, nullable);
  if (arrays.length > 0) return mergeArrays(arrays, base, nullable);
  if (scalars.length > 0) return mergeScalars(scalars, base, nullable);
  return { ...base };
}

/**
 * 深拷贝任意 JSON Schema，并做上游兼容归一化：
 * - 折叠所有层级的 `anyOf`
 * - 丢弃所有层级的 `pattern`
 *
 * `oneOf`、长度约束与其余关键字原样保留；纯函数实现，不会修改入参
 * （MCP 缓存的 schema 对象可安全复用）。
 */
export function sanitizeRawToolSchema<T>(node: T): T {
  return walkSchema(node) as T;
}

/** `properties`/`$defs` 这类「名字 → schema」的映射：键名不是关键字，必须原样保留。 */
const SCHEMA_MAP_KEYS = new Set([
  "properties",
  "$defs",
  "definitions",
  "dependentSchemas",
  "patternProperties",
]);

/** 值为 schema 数组的关键字。 */
const SCHEMA_ARRAY_KEYS = new Set(["anyOf", "oneOf", "allOf", "prefixItems"]);

function walkSchema(value: any): any {
  if (Array.isArray(value)) return value.map(walkSchema);
  if (!isSchemaNode(value)) return value;

  const copy: SchemaNode = {};
  for (const [key, child] of Object.entries(value)) {
    // pattern 会与长度约束一起进入上游 strict 编译器的正则交集判定；
    // 模型提示保留长度约束即可，字符集由运行时 / MCP 服务端校验兜底。
    if (key === "pattern") continue;
    if (VALUE_KEYS.has(key)) {
      setOwn(copy, key, cloneJsonValue(child));
      continue;
    }
    if (SCHEMA_MAP_KEYS.has(key) && isSchemaNode(child)) {
      const schemas: SchemaNode = {};
      for (const [name, definition] of Object.entries(child)) {
        setOwn(schemas, name, walkSchema(definition));
      }
      setOwn(copy, key, schemas);
      continue;
    }
    if (SCHEMA_ARRAY_KEYS.has(key) && Array.isArray(child)) {
      setOwn(copy, key, child.map(walkSchema));
      continue;
    }
    setOwn(copy, key, walkSchema(child));
  }

  if (!Array.isArray(copy.anyOf)) return copy;
  const branches = copy.anyOf as unknown[];
  delete copy.anyOf;
  return collapseAnyOfBranches(branches, copy);
}
