import {
  type Checker,
  IndexKind,
  SymbolFlags,
  type Type,
  TypeFlags,
  TypeFormatFlags,
} from "tsrs/sync";
import type { CallExpression, Expression, Identifier, ImportDeclaration } from "tsrs/ast";
import { isIdentifier, isImportDeclaration, isPropertyAccessExpression } from "tsrs/ast/is";
import type { Decl, Expr, TypeExpr } from "../../ast.ts";
import { diagnosticError } from "../../diagnostic_model.ts";
import {
  callbackParamRefsFromCall,
  dedupeVariants,
  functionVariantsFromSignature,
  jsMemberTypeFromTsType,
  nestedForeignTypeRefs,
  nominalGenericConstructor,
  nominalObjectTypeName,
  typeExprFromTsType,
} from "./type_mapping.ts";
import {
  findCallInitializer,
  findDeclaredValue,
  findVariable,
  jsGlobalSource,
  jsModuleSource,
  type JsReflectionRequest,
  type JsReflectionSource,
  prepareReflectionSources,
  reflectSource,
  setActiveJsReflectionBasePath,
  typeOfSymbol,
} from "./host.ts";
import type {
  JsCallableVariant,
  JsCallArgHint,
  JsCallbackParamRefs,
  JsMemberType,
  JsTypeRef,
} from "./type_refs.ts";
export type * from "./type_refs.ts";
import { tsTypeFromTypeExpr, typeExprKey } from "./ts_type_expr.ts";
import { functionArgExpr, functionTypeFromCall } from "./call_signature.ts";
import { fn, name, varType } from "../type_expr.ts";

const memberCache = new Map<string, JsMemberType | undefined>();
const namespaceCache = new Map<string, JsMemberType[]>();
const refTypeCache = new Map<string, TypeExpr | undefined>();
const refMemberPathCache = new Map<string, boolean>();
const missingMemberCache = new Map<string, { receiver: string; member: string } | undefined>();
const refMemberTypeTextCache = new Map<string, string | undefined>();
const deepCallCache = new Map<string, DeepReflection | undefined>();

export type DeepReflection = {
  type: TypeExpr;
  records: Extract<Decl, { kind: "RecordDecl" }>[];
};

export function prepareInitialJsImportReflection(
  modules: Array<{
    filePath: string;
    decls: Extract<Decl, { kind: "JsImportDecl" }>[];
  }>,
): void {
  try {
    prepareReflectionSources(initialJsImportReflectionRequests(modules));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const declarations = modules.flatMap((module) => module.decls);
    const declaration = declarations.find((decl) =>
      decl.target.kind === "JsModule" && message.includes(decl.target.specifier)
    ) ?? declarations.find((decl) =>
      decl.target.kind === "JsModule"
    );
    throw diagnosticError(error, declaration?.node, "ffi.import-resolution");
  }
}

export function initialJsImportReflectionRequests(
  modules: Array<{
    filePath: string;
    decls: Extract<Decl, { kind: "JsImportDecl" }>[];
  }>,
): JsReflectionRequest[] {
  const requests = modules.flatMap(({ filePath, decls }) => {
    const previous = setActiveJsReflectionBasePath(filePath);
    try {
      return decls.flatMap(initialJsImportDeclReflectionRequests);
    } finally {
      setActiveJsReflectionBasePath(previous);
    }
  });
  return requests;
}

function initialJsImportDeclReflectionRequests(
  decl: Extract<Decl, { kind: "JsImportDecl" }>,
): JsReflectionRequest[] {
  if (decl.typeOnly || decl.target.kind === "JsMeta" || decl.target.kind === "JsWorker") return [];
  const target = reflectionTarget(decl.target);
  if (decl.clause.kind === "Namespace") {
    return target
      ? [{ label: target.key, source: target.source, sharedSource: target.source }]
      : [];
  }
  const requests: JsReflectionRequest[] = [];
  for (const spec of decl.clause.specs) {
    const deep = spec.type?.kind === "TVar" && spec.type.name === "_deep_";
    if (spec.type && !deep) continue;
    if (decl.target.kind === "JsGlobalRoot") {
      const ref = jsGlobalValueRef(spec.name);
      const sharedSource = jsGlobalSource(spec.name).source;
      requests.push(
        { label: `${ref.key}.new`, source: ref.source, sharedSource },
        { label: `${ref.key}:call`, source: ref.source, sharedSource },
      );
      continue;
    }
    if (!target) continue;
    const ref = jsTargetMemberValueRef(target, spec.name);
    requests.push(
      { label: `${ref.key}.new`, source: ref.source, sharedSource: target.source },
      targetMemberReflectionRequest(target, spec.name),
    );
  }
  return requests;
}

function reflectionTarget(target: Extract<Decl, { kind: "JsImportDecl" }>["target"]) {
  if (target.kind === "JsGlobal") return jsGlobalSource(target.path);
  if (target.kind === "JsModule") return jsModuleSource(target.specifier);
  return undefined;
}

function targetMemberReflectionRequest(
  target: JsReflectionSource,
  name: string,
): JsReflectionRequest {
  return {
    label: `${target.key}.${name}`,
    source: `${target.source}\nconst __wm_member = ${propertyPath("__wm_target", [name])};`,
    sharedSource: target.source,
  };
}

export function jsGlobalMembers(path: string): JsMemberType[] {
  const target = jsGlobalSource(path);
  const cached = namespaceCache.get(target.key);
  if (cached) return cached;
  const reflected = reflectSource(
    target.key,
    target.source,
    (checker, sourceFile) => {
      const targetExpression = findVariable(sourceFile, "__wm_target")?.initializer ??
        findDeclaredValue(sourceFile, "__wm_target");
      if (!targetExpression) return [];
      const members: JsMemberType[] = [];
      for (const symbol of checker.getTypeAtLocation(targetExpression).getProperties()) {
        const type = typeOfSymbol(checker, symbol);
        const memberName = symbol.name;
        const access = propertyPath("__wm_target", [memberName]);
        const mapped = type
          ? jsMemberTypeFromTsType(
            checker,
            type,
            (index) =>
              returnTypeRef(
                `${target.key}.${memberName}:return:${index}`,
                target.source,
                `ReturnType<typeof ${access}>`,
              ),
          )
          : undefined;
        if (mapped?.type.kind === "TFn") members.push({ name: symbol.name, ...mapped });
      }
      return members;
    },
  );
  namespaceCache.set(target.key, reflected);
  return reflected;
}

export function jsGlobalTargetInfo(
  path: string,
): { exists: boolean; suggestion?: string } {
  const target = jsGlobalSource(path);
  return reflectSource(
    `${target.key}:target-info`,
    target.source,
    (checker, sourceFile) => {
      const expression = findVariable(sourceFile, "__wm_target")?.initializer;
      if (!expression) return { exists: false };
      const symbol = isPropertyAccessExpression(expression)
        ? checker.getSymbolAtLocation(expression.name)
        : checker.getSymbolAtLocation(expression);
      if (symbol) return { exists: true };
      const root = leftmostIdentifier(expression);
      if (!root) return { exists: false };
      const suggestion = checker.getSymbolsInScope(root, SymbolFlags.Value)
        .map((candidate) => candidate.name)
        .find((name) => name !== root.text && name.toLowerCase() === root.text.toLowerCase());
      return suggestion ? { exists: false, suggestion } : { exists: false };
    },
  );
}

export function jsGlobalMember(path: string, name: string): JsMemberType | undefined {
  return jsTargetMember(jsGlobalSource(path), name);
}

export function jsModuleMembers(specifier: string): JsMemberType[] {
  const target = jsModuleSource(specifier);
  const cached = namespaceCache.get(target.key);
  if (cached) return cached;
  const reflected = reflectSource(
    target.key,
    target.source,
    (checker, sourceFile) => {
      const targetExpression = findVariable(sourceFile, "__wm_target")?.initializer ??
        findDeclaredValue(sourceFile, "__wm_target");
      if (!targetExpression) return [];
      const members: JsMemberType[] = [];
      for (const symbol of checker.getTypeAtLocation(targetExpression).getProperties()) {
        const type = typeOfSymbol(checker, symbol);
        const memberName = symbol.name;
        const access = propertyPath("__wm_target", [memberName]);
        const mapped = type
          ? jsMemberTypeFromTsType(
            checker,
            type,
            (index) =>
              returnTypeRef(
                `${target.key}.${memberName}:return:${index}`,
                target.source,
                `ReturnType<typeof ${access}>`,
              ),
          )
          : undefined;
        if (mapped?.type.kind === "TFn") members.push({ name: symbol.name, ...mapped });
      }
      return members;
    },
  );
  namespaceCache.set(target.key, reflected);
  return reflected;
}

export function jsModuleMember(specifier: string, name: string): JsMemberType | undefined {
  return jsTargetMember(jsModuleSource(specifier), name);
}

export function jsGlobalValueRef(name: string): JsTypeRef {
  const target = jsGlobalSource(name);
  return {
    key: `global-value:${name}`,
    source: `${target.source}\nconst __wm_ref_${sanitize(name)} = ${name};`,
    expr: `__wm_ref_${sanitize(name)}`,
  };
}

export function jsGlobalRootNamespaceRef(): JsTypeRef {
  const target = jsGlobalSource("globalThis");
  return {
    key: "global:namespace",
    source: target.source,
    expr: "__wm_target",
    type: name("Js.Object"),
  };
}

export function jsGlobalNamespaceRef(path: string): JsTypeRef {
  const target = jsGlobalSource(path);
  return {
    key: `${target.key}:namespace`,
    source: target.source,
    expr: "__wm_target",
    type: name("Js.Object"),
  };
}

export function jsModuleNamespaceRef(specifier: string): JsTypeRef {
  const target = jsModuleSource(specifier);
  return {
    key: `${target.key}:namespace`,
    source: target.source,
    expr: "__wm_target",
    type: name("Js.Object"),
    moduleNamespaceSpecifier: specifier,
  };
}

export function jsTypeExprValueRef(key: string, type: TypeExpr): JsTypeRef {
  const refName = `__wm_ref_${sanitize(key)}`;
  return {
    key,
    source: `declare const ${refName}: ${tsTypeFromTypeExpr(type)};`,
    expr: refName,
    type,
  };
}

export function jsGlobalMemberValueRef(path: string, name: string): JsTypeRef {
  return {
    ...jsTargetMemberValueRef(jsGlobalSource(path), name),
    constructorTypeRef: jsGlobalMemberTypeRef(path, name),
  };
}

export function jsModuleMemberValueRef(specifier: string, name: string): JsTypeRef {
  return {
    ...jsTargetMemberValueRef(jsModuleSource(specifier), name),
    constructorTypeRef: jsModuleTypeRef(specifier, name),
  };
}

function jsTargetMemberValueRef(target: JsReflectionSource, name: string): JsTypeRef {
  const key = `${target.key}.${name}:value`;
  const refName = `__wm_ref_${sanitize(key)}`;
  return {
    key,
    source: `${target.source}\nconst ${refName} = ${propertyPath("__wm_target", [name])};`,
    expr: refName,
  };
}

function leftmostIdentifier(expression: Expression): Identifier | undefined {
  let current = expression;
  while (isPropertyAccessExpression(current)) current = current.expression;
  return isIdentifier(current) ? current : undefined;
}

export function jsGlobalValueMember(name: string): JsMemberType | undefined {
  const ref = jsGlobalValueRef(name);
  const key = `${ref.key}:call`;
  if (memberCache.has(key)) return memberCache.get(key);
  const reflected = reflectSource(
    key,
    ref.source,
    (checker, sourceFile) => {
      const value = findVariable(sourceFile, ref.expr)?.initializer;
      if (!value) return undefined;
      const mapped = jsMemberTypeFromTsType(
        checker,
        checker.getTypeAtLocation(value),
        (index) =>
          returnTypeRef(`${key}:return:${index}`, ref.source, `ReturnType<typeof ${ref.expr}>`),
        (index, paramIndex, callbackParamIndex, callbackParamType) =>
          typeRefFromTsType(
            `${key}:callback:${index}:${paramIndex}:${callbackParamIndex}`,
            checker,
            callbackParamType,
            ref.source,
          ),
      );
      return mapped ? { name, ...mapped } : undefined;
    },
  );
  memberCache.set(key, reflected);
  return reflected;
}

export function jsPrimitiveValueRef(name: "String" | "Real64.Real" | "Bool"): JsTypeRef {
  const tsType = name === "String" ? "string" : name === "Real64.Real" ? "number" : "boolean";
  const suffix = `primitive_${tsType}`;
  return {
    key: `primitive:${tsType}`,
    source: `declare const __wm_ref_${suffix}: ${tsType};`,
    expr: `__wm_ref_${suffix}`,
    type: { kind: "TName", name, args: [] },
  };
}

export function jsGlobalTypeRef(name: string): JsTypeRef {
  if (name === "JsNever") return typeRefFromSource("ts:never", "", "never");
  const generic = reflectSource(`global-generic-type:${name}`, "export {};", (checker, sf) => {
    const symbol = checker.resolveName(name, SymbolFlags.Type, sf, false);
    return symbol && nominalGenericConstructor(checker, checker.getDeclaredTypeOfSymbol(symbol));
  });
  if (generic) {
    return {
      ...typeRefFromSource(
        generic.key,
        "",
        `${generic.expression}<${Array.from({ length: generic.arity }, () => "any").join(", ")}>`,
      ),
      generic,
    };
  }
  return typeRefFromSource(`global-type:${name}`, "", name);
}

/** Reconstruct one concrete TS instance from its nominal HM type arguments. */
export function instantiateJsTypeRef(
  ref: JsTypeRef,
  type: TypeExpr,
  foreignRefs: Map<string, JsTypeRef>,
): JsTypeRef | undefined {
  if (!ref.generic || type.kind !== "TName" || type.args.length !== ref.generic.arity) return ref;
  const sources: string[] = [];
  const render = (arg: TypeExpr): string | undefined => {
    if (arg.kind === "TVar") return undefined;
    if (arg.kind === "TTuple") {
      const items = arg.items.map(render);
      return items.every((item) => item !== undefined) ? `[${items.join(", ")}]` : undefined;
    }
    if (arg.kind === "TFn") {
      const params = arg.params.map(render);
      const result = render(arg.result);
      return result && params.every((item) => item !== undefined)
        ? `(${params.map((item, index) => `arg${index}: ${item}`).join(", ")}) => ${result}`
        : undefined;
    }
    const nested = foreignRefs.get(arg.name);
    if (nested) {
      const instance = instantiateJsTypeRef(nested, arg, foreignRefs);
      if (!instance) return undefined;
      const index = sources.length;
      sources.push(hygienicArgSource(instance.source, index));
      return `typeof ${hygienicArgExpr(instance.expr, index)}`;
    }
    if (
      ["String", "Real64.Real", "Bool", "Void", "Js.Value", "Js.Object", "JsNever"].includes(
        arg.name,
      )
    ) {
      return tsTypeFromTypeExpr(arg);
    }
    if (arg.name === "Js.Array" && arg.args.length === 1) {
      const element = render(arg.args[0]);
      return element ? `Array<${element}>` : undefined;
    }
    return undefined;
  };
  const args = type.args.map(render);
  if (args.some((arg) => arg === undefined)) return undefined;
  const key = `${ref.generic.key}<${type.args.map(typeExprKey).join(",")}>`;
  const value = typeRefFromSource(
    key,
    sources.join("\n"),
    `${ref.generic.expression}<${args.join(", ")}>`,
  );
  return { ...value, generic: ref.generic, type };
}

export function jsGlobalMemberTypeRef(path: string, name: string): JsTypeRef {
  const target = jsGlobalSource(path);
  return typeRefFromSource(`global-type:${path}.${name}`, target.source, `${path}.${name}`);
}

export function jsModuleTypeRef(specifier: string, name: string): JsTypeRef {
  const target = jsModuleSource(specifier);
  const generic = reflectSource(
    target.key,
    target.source,
    (checker, sf) => {
      let imported: ImportDeclaration | undefined;
      sf.forEachChild((node) => {
        if (isImportDeclaration(node)) imported = node;
      });
      const symbol = imported ? checker.getSymbolAtLocation(imported.moduleSpecifier) : undefined;
      const exported = symbol
        ? checker.getExportsOfModule(symbol).find((item) => item.name === name)
        : undefined;
      if (!exported) return undefined;
      const declared = exported.flags & SymbolFlags.Alias
        ? checker.getAliasedSymbol(exported)
        : exported;
      return nominalGenericConstructor(checker, checker.getDeclaredTypeOfSymbol(declared));
    },
  );
  if (generic) {
    return {
      ...typeRefFromSource(
        generic.key,
        target.source,
        `${generic.expression}<${Array.from({ length: generic.arity }, () => "any").join(", ")}>`,
      ),
      generic,
    };
  }
  return typeRefFromSource(
    `module-type:${specifier}.${name}`,
    target.source,
    `__wm_target.${name}`,
  );
}

export function jsConstructMember(ref: JsTypeRef): JsMemberType | undefined {
  const key = `${ref.key}.new`;
  if (memberCache.has(key)) return memberCache.get(key);
  const reflected = reflectSource(
    key,
    ref.source,
    (checker, sourceFile) => {
      const ctor = findVariable(sourceFile, ref.expr)?.initializer ??
        findDeclaredValue(sourceFile, ref.expr);
      if (!ctor) return undefined;
      const variants = dedupeVariants(
        checker.getTypeAtLocation(ctor).getConstructSignatures().flatMap((signature, index) =>
          functionVariantsFromSignature(
            checker,
            signature,
            (paramIndex, callbackParamIndex, callbackParamType) =>
              typeRefFromTsType(
                `${key}:callback:${index}:${paramIndex}:${callbackParamIndex}`,
                checker,
                callbackParamType,
                ref.source,
              ),
          ).map((variant) => ({
            ...variant,
            resultRef: constructReturnRef(
              `${key}:return:${index}`,
              ref.source,
              ref.expr,
              ref,
            ),
          }))
        ),
      );
      if (variants.length === 0) return undefined;
      return {
        name: "new",
        type: variants[0].type,
        overloads: variants.length > 1 ? variants.map((variant) => variant.type) : undefined,
        variants,
      };
    },
  );
  memberCache.set(key, reflected);
  return reflected;
}

export function jsRefMember(ref: JsTypeRef, path: string[]): JsMemberType | undefined {
  const key = `${ref.key}.${path.join(".")}`;
  if (memberCache.has(key)) return memberCache.get(key);
  const access = propertyPath(ref.expr, path);
  const reflected = reflectSource(
    key,
    `${ref.source}\nconst __wm_member = ${access};`,
    (checker, sourceRoot, program) => {
      const member = findVariable(sourceRoot, "__wm_member")?.initializer;
      if (!member) return undefined;
      if (
        program.getSemanticDiagnostics(sourceRoot.getSourceFile().fileName).some((diagnostic) =>
          diagnostic.pos >= member.getStart() && diagnostic.pos < member.end
        )
      ) return undefined;
      const propertyType = checker.getTypeAtLocation(member);
      const mapped = jsMemberTypeFromTsType(
        checker,
        propertyType,
        (index) =>
          returnTypeRef(`${key}:return:${index}`, ref.source, `ReturnType<typeof ${access}>`),
        (index, paramIndex, callbackParamIndex, callbackParamType) =>
          typeRefFromTsType(
            `${key}:callback:${index}:${paramIndex}:${callbackParamIndex}`,
            checker,
            callbackParamType,
            ref.source,
          ),
      );
      if (mapped) return { name: path.at(-1)!, ...mapped };
      if (propertyType.getCallSignatures().length > 0) return undefined;
      const type = typeExprFromTsType(checker, propertyType);
      if (!type) return undefined;
      const resultRef = returnTypeRef(`${key}:property`, ref.source, `typeof ${access}`);
      const generic =
        type.kind === "TName" && type.name === nominalObjectTypeName(checker, propertyType)
          ? nominalGenericConstructor(checker, propertyType)
          : undefined;
      return {
        name: path.at(-1)!,
        type,
        variants: [{
          type,
          resultRef: {
            ...resultRef,
            type,
            generic,
            nestedTypeRefs: nestedForeignTypeRefs(checker, propertyType, resultRef.source),
          },
        }],
      };
    },
  );
  memberCache.set(key, reflected);
  return reflected;
}

export function jsRefHasMemberPath(ref: JsTypeRef, path: string[]): boolean {
  const key = `${ref.key}:has-member:${path.join(".")}`;
  const cached = refMemberPathCache.get(key);
  if (cached !== undefined) return cached;
  const reflected = reflectSource(
    key,
    ref.source,
    (checker, sourceFile) => {
      const value = findVariable(sourceFile, ref.expr)?.initializer ??
        findDeclaredValue(sourceFile, ref.expr);
      if (!value) return false;
      let type = checker.getTypeAtLocation(value);
      for (const segment of path) {
        const symbol = type.getProperty(segment);
        if (!symbol) return false;
        const next = typeOfSymbol(checker, symbol);
        if (!next) return false;
        type = next;
      }
      return true;
    },
  );
  refMemberPathCache.set(key, reflected);
  return reflected;
}

/** Only reject absent members on a known, closed receiver; opaque and indexed values stay dynamic. */
export function jsRefMissingMember(
  ref: JsTypeRef,
  path: string[],
): { receiver: string; member: string } | undefined {
  const key = `${ref.key}:missing-member:${path.join(".")}`;
  if (missingMemberCache.has(key)) return missingMemberCache.get(key);
  const missing = reflectSource(key, ref.source, (checker, sourceFile) => {
    const value = findVariable(sourceFile, ref.expr)?.initializer ??
      findDeclaredValue(sourceFile, ref.expr);
    if (!value) return undefined;
    let type = checker.getTypeAtLocation(value);
    for (const segment of path) {
      if (type.flags & (TypeFlags.Any | TypeFlags.Unknown | TypeFlags.TypeParameter)) {
        return undefined;
      }
      const receiver = checker.typeToString(type, undefined, TypeFormatFlags.NoTruncation);
      if (receiver === "object" || receiver === "Object") return undefined;
      const symbol = type.getProperty(segment);
      if (!symbol) {
        if (checker.getIndexTypeOfType(type, IndexKind.String)) return undefined;
        return { receiver, member: segment };
      }
      const next = typeOfSymbol(checker, symbol);
      if (!next) return undefined;
      type = next;
    }
    return undefined;
  });
  missingMemberCache.set(key, missing);
  return missing;
}

export function jsRefMemberTypeText(ref: JsTypeRef, path: string[]): string | undefined {
  const key = `${ref.key}:member-type-text:${path.join(".")}`;
  if (refMemberTypeTextCache.has(key)) return refMemberTypeTextCache.get(key);
  const reflected = reflectSource(
    key,
    ref.source,
    (checker, sourceFile) => {
      const value = findVariable(sourceFile, ref.expr)?.initializer ??
        findDeclaredValue(sourceFile, ref.expr);
      if (!value) return undefined;
      let type = checker.getTypeAtLocation(value);
      for (const segment of path) {
        const symbol = type.getProperty(segment);
        if (!symbol) return undefined;
        const next = typeOfSymbol(checker, symbol);
        if (!next) return undefined;
        type = next;
      }
      return checker.typeToString(type, undefined, TypeFormatFlags.NoTruncation);
    },
  );
  refMemberTypeTextCache.set(key, reflected);
  return reflected;
}

export function jsRefTypeExpr(ref: JsTypeRef): TypeExpr | undefined {
  if (ref.type) return ref.type;
  const key = `${ref.key}:type`;
  if (refTypeCache.has(key)) return refTypeCache.get(key);
  const reflected = reflectSource(
    key,
    ref.source,
    (checker, sourceFile) => {
      const value = findVariable(sourceFile, ref.expr)?.initializer ??
        findDeclaredValue(sourceFile, ref.expr);
      if (!value) return undefined;
      const symbol = checker.getSymbolAtLocation(value);
      const type = symbol
        ? checker.getTypeOfSymbolAtLocation(symbol, value)
        : checker.getTypeAtLocation(value);
      return typeExprFromTsType(checker, type, "param");
    },
  );
  refTypeCache.set(key, reflected);
  return reflected;
}

export function jsRefCallMember(
  ref: JsTypeRef,
  path: string[],
  args: JsCallArgHint[],
): JsMemberType | undefined {
  if (jsRefMissingMember(ref, path)) return undefined;
  return jsRefCallTarget(ref, path, args, path.at(-1) ?? "call");
}

export function jsRefCall(ref: JsTypeRef, args: JsCallArgHint[]): JsMemberType | undefined {
  return jsRefCallTarget(ref, [], args, "call");
}

export function jsRefDeepCall(
  ref: JsTypeRef,
  args: Expr[],
): DeepReflection | undefined {
  const argExprs = args.map(tsLiteralExprFromWorkman);
  if (argExprs.some((arg) => arg === undefined)) return undefined;
  const key = `${ref.key}:deep(${argExprs.join(",")})`;
  if (deepCallCache.has(key)) return deepCallCache.get(key);
  const callExpr = `${ref.expr}(${argExprs.join(", ")})`;
  const source = `${ref.source}\nconst __wm_deep_result = ${callExpr};`;
  const reflected = reflectSource(
    key,
    source,
    (checker, sourceFile) => {
      const result = findVariable(sourceFile, "__wm_deep_result");
      if (!result) return undefined;
      const records: Extract<Decl, { kind: "RecordDecl" }>[] = [];
      const type = deepTypeExprFromTsType(
        checker,
        checker.getTypeAtLocation(result.name),
        key,
        ["Result"],
        records,
        0,
      );
      return type ? { type, records } : undefined;
    },
  );
  deepCallCache.set(key, reflected);
  return reflected;
}

function jsRefCallTarget(
  ref: JsTypeRef,
  path: string[],
  args: JsCallArgHint[],
  name: string,
): JsMemberType | undefined {
  const literalKey = args
    .map((arg) =>
      arg.kind === "string"
        ? JSON.stringify(arg.value)
        : arg.kind === "number"
        ? String(arg.value)
        : arg.kind === "function"
        ? `fn/${arg.arity}:${arg.paramTypes?.map(typeExprKey).join(",") ?? "?"}:${
          arg.resultRef?.key ?? (arg.resultType ? typeExprKey(arg.resultType) : "?")
        }`
        : arg.kind === "ref"
        ? `ref/${arg.ref.key}`
        : "?"
    )
    .join(",");
  const key = `${ref.key}.${path.join(".")}(${literalKey})`;
  if (memberCache.has(key)) return memberCache.get(key);
  const access = propertyPath(ref.expr, path);
  const argExprs = args.map((arg, index) =>
    arg.kind === "string"
      ? JSON.stringify(arg.value)
      : arg.kind === "number"
      ? String(arg.value)
      : arg.kind === "function"
      ? functionArgExpr(index, arg)
      : `__wm_arg_${index}`
  );
  const reflectedArgs = args
    .map((arg, index) => arg.kind === "ref" ? { arg, index } : undefined)
    .filter((item): item is { arg: Extract<JsCallArgHint, { kind: "ref" }>; index: number } =>
      !!item
    );
  const argSources = reflectedArgs
    .map(({ arg, index }) => hygienicArgSource(arg.ref.source, index))
    .concat(
      args.flatMap((arg, index) =>
        arg.kind === "function" && arg.resultRef
          ? [hygienicArgSource(arg.resultRef.source, index + args.length)]
          : []
      ),
    ).join("\n");
  const argDecls = args
    .flatMap((arg, index) => {
      if (arg.kind === "unknown") return [`declare const __wm_arg_${index}: any;`];
      if (arg.kind === "number") return [];
      if (arg.kind === "function") {
        return [
          `declare const __wm_cb_return_${index}: ${
            arg.resultRef
              ? `typeof ${hygienicArgExpr(arg.resultRef.expr, index + args.length)}`
              : arg.resultType
              ? tsTypeFromTypeExpr(arg.resultType)
              : "any"
          };`,
        ];
      }
      if (arg.kind === "ref") {
        return [
          `declare const __wm_arg_${index}: typeof ${hygienicArgExpr(arg.ref.expr, index)};`,
        ];
      }
      return [];
    })
    .filter((line) => line.length > 0)
    .join("\n");
  const callExpr = `${access}(${argExprs.join(", ")})`;
  const reflected = reflectSource(
    key,
    `${ref.source}\n${argSources}\n${argDecls}\nconst __wm_call_result = ${callExpr};`,
    (checker, sourceRoot, program) => {
      const call = findCallInitializer(sourceRoot, "__wm_call_result");
      if (!call) return undefined;
      if (
        ref.key.startsWith("callable:") &&
        program.getSemanticDiagnostics(call.getSourceFile().fileName).some((diagnostic) =>
          diagnostic.pos >= call.getStart() && diagnostic.pos < call.end
        )
      ) return undefined;
      const signature = checker.getResolvedSignature(call);
      if (!signature) return undefined;
      const type = functionTypeFromCall(checker, call, signature, args);
      if (!type) return undefined;
      const callbackParamRefs = callbackParamRefsFromCall(
        checker,
        call,
        args,
        typeRefFromTsType,
        key,
      );
      const callSource =
        `${ref.source}\n${argSources}\n${argDecls}\nconst __wm_call_result = ${callExpr};`;
      return {
        name,
        type,
        variants: [{
          type,
          callbackParamRefs,
          resultRef: callResultTypeRef(checker, call, type, `${key}:return`, callSource),
        }],
      };
    },
  );
  memberCache.set(key, reflected);
  return reflected;
}

function hygienicArgSource(source: string, index: number): string {
  return source.replace(
    /\b__wm_[A-Za-z0-9_$]+\b/g,
    (identifier) => hygienicArgIdentifier(identifier, index),
  );
}

function hygienicArgExpr(expr: string, index: number): string {
  return expr.replace(
    /\b__wm_[A-Za-z0-9_$]+\b/g,
    (identifier) => hygienicArgIdentifier(identifier, index),
  );
}

function hygienicArgIdentifier(identifier: string, index: number): string {
  return `${identifier}_nested_${index}`;
}

function callResultTypeRef(
  checker: Checker,
  call: CallExpression,
  callType: TypeExpr,
  key: string,
  source: string,
): JsTypeRef {
  const resultType = callType.kind === "TFn" ? callType.result : callType;
  const actual = checker.getTypeAtLocation(call);
  const generic =
    resultType.kind === "TName" && resultType.name === nominalObjectTypeName(checker, actual)
      ? nominalGenericConstructor(checker, actual)
      : undefined;
  const ref: JsTypeRef = {
    ...returnTypeRef(key, source, "typeof __wm_call_result"),
    generic,
    ...(generic ? { type: resultType } : {}),
    nestedTypeRefs: nestedForeignTypeRefs(
      checker,
      actual,
      source,
      false,
      "typeof __wm_call_result",
    ),
  };
  if (
    resultType.kind !== "TName" || resultType.name !== "Js.Array" ||
    resultType.args.length !== 1
  ) return ref;
  const element = resultType.args[0];
  if (element.kind !== "TName" || element.args.length !== 0 || element.name.startsWith("Js.")) {
    return ref;
  }
  const actualResult = checker.getTypeAtLocation(call);
  const actualElement = checker.getIndexTypeOfType(actualResult, IndexKind.Number);
  if (!actualElement || nominalObjectTypeName(checker, actualElement) !== element.name) return ref;
  const elementKey = `${key}:element`;
  const elementRef = typeRefFromSource(
    elementKey,
    source,
    "typeof __wm_call_result[number]",
  );
  elementRef.type = element;
  ref.nestedTypeRefs = [elementRef];
  return ref;
}

function deepTypeExprFromTsType(
  checker: Checker,
  type: Type,
  key: string,
  path: string[],
  records: Extract<Decl, { kind: "RecordDecl" }>[],
  depth: number,
): TypeExpr | undefined {
  const callable = jsMemberTypeFromTsType(checker, type);
  const callableType = widestCallableType(callable);
  if (callableType) return callableType;
  const shallow = typeExprFromTsType(checker, type);
  if (shallow && !(shallow.kind === "TName" && shallow.name === "Js.Object")) return shallow;
  if (depth >= 3 || !isFiniteObjectForDeepReflection(checker, type)) return shallow;
  const fields = type.getProperties()
    .map((symbol) => {
      const fieldType = typeOfSymbol(checker, symbol);
      if (!fieldType) return undefined;
      const field = deepTypeExprFromTsType(
        checker,
        fieldType,
        key,
        [...path, symbol.name],
        records,
        depth + 1,
      );
      return field ? { name: symbol.name, type: field } : undefined;
    })
    .filter((field): field is { name: string; type: TypeExpr } => !!field);
  if (fields.length === 0) return shallow;
  const name = deepRecordName(key, path);
  if (!records.some((record) => record.name === name)) {
    records.push({
      kind: "RecordDecl",
      exported: true,
      name,
      params: [],
      fields,
    });
  }
  return { kind: "TName", name, args: [] };
}

function widestCallableType(member: Omit<JsMemberType, "name"> | undefined): TypeExpr | undefined {
  const variants = member?.variants?.map((variant) => variant.type) ??
    (member ? [member.type, ...(member.overloads ?? [])] : []);
  return variants
    .filter((type): type is Extract<TypeExpr, { kind: "TFn" }> => type.kind === "TFn")
    .sort((left, right) => right.params.length - left.params.length)[0];
}

function isFiniteObjectForDeepReflection(checker: Checker, type: Type): boolean {
  if (!(type.flags & TypeFlags.Object)) return false;
  const props = type.getProperties();
  if (props.length === 0 || props.length > 32) return false;
  const text = checker.typeToString(type);
  return !/\b(globalThis|Window|Document|ObjectConstructor|ArrayConstructor)\b/.test(text);
}

function deepRecordName(key: string, path: string[]): string {
  return `__Deep_${sanitize(`${key}_${path.join("_")}`)}`;
}

function tsLiteralExprFromWorkman(expr: Expr): string | undefined {
  switch (expr.kind) {
    case "String":
      return JSON.stringify(expr.value);
    case "Int":
    case "Float":
      return String(expr.value);
    case "Bool":
      return expr.value ? "true" : "false";
    case "Void":
      return "undefined";
    case "JsonArray":
      return `(${`[${expr.items.map(tsLiteralExprFromWorkman).join(", ")}]`} as const)`;
    case "JsonObject":
      return `(${`{${
        expr.fields.map((field) => {
          const value = tsLiteralExprFromWorkman(field.value);
          return value === undefined ? undefined : `${JSON.stringify(field.key)}: ${value}`;
        }).join(", ")
      }}`} as const)`;
    case "Record": {
      const fields = expr.fields.map((field) => {
        if (field.kind !== "Field") return undefined;
        const value = tsLiteralExprFromWorkman(field.value);
        return value === undefined ? undefined : `${JSON.stringify(field.name)}: ${value}`;
      });
      if (fields.some((field) => field === undefined)) return undefined;
      return `({${fields.join(", ")}} as const)`;
    }
    case "Ascribed":
      return tsLiteralExprFromWorkman(expr.value);
    default:
      return undefined;
  }
}

function jsTargetMember(target: JsReflectionSource, name: string): JsMemberType | undefined {
  const key = `${target.key}.${name}`;
  if (memberCache.has(key)) return memberCache.get(key);
  const access = propertyPath("__wm_target", [name]);
  const reflected = reflectSource(
    key,
    `${target.source}\nconst __wm_member = ${access};`,
    (checker, sourceFile) => {
      const member = findVariable(sourceFile, "__wm_member")?.initializer;
      if (!member) return undefined;
      const mapped = jsMemberTypeFromTsType(
        checker,
        checker.getTypeAtLocation(member),
        (index) =>
          returnTypeRef(`${key}:return:${index}`, target.source, `ReturnType<typeof ${access}>`),
        (index, paramIndex, callbackParamIndex, callbackParamType) =>
          typeRefFromTsType(
            `${key}:callback:${index}:${paramIndex}:${callbackParamIndex}`,
            checker,
            callbackParamType,
            target.source,
          ),
      );
      return mapped ? { name, ...mapped } : undefined;
    },
  );
  memberCache.set(key, reflected);
  return reflected;
}

function returnTypeRef(key: string, source: string, typeExpr: string): JsTypeRef {
  const suffix = sanitize(key);
  const typeName = `__wm_return_${suffix}`;
  const expr = `__wm_ref_${suffix}`;
  return {
    key,
    source: `${source}\ntype ${typeName} = ${typeExpr};\ndeclare const ${expr}: ${typeName};`,
    expr,
  };
}

function typeRefFromTsType(
  key: string,
  checker: Checker,
  type: Type,
  source = "",
): JsTypeRef {
  const nominal = nominalObjectTypeName(checker, type);
  if (nominal) {
    const generic = nominalGenericConstructor(checker, type);
    if (generic) {
      const ref = typeRefFromSource(
        key,
        source,
        checker.typeToString(type, undefined, TypeFormatFlags.UseFullyQualifiedType),
      );
      return { ...ref, generic, type: typeExprFromTsType(checker, type, "param") };
    }
    const expression = checker.typeToString(
      type,
      undefined,
      TypeFormatFlags.UseFullyQualifiedType,
    );
    const symbol = type.getAliasSymbol() ?? type.getSymbol();
    const qualified = symbol && checker.getFullyQualifiedName(symbol).replace(/^global\./, "");
    const nominalKey = qualified && !qualified.startsWith('"')
      ? `global-type:${qualified}`
      : `nominal-type:${expression}`;
    const ref = typeRefFromSource(nominalKey, source, expression);
    return { ...ref, type: { kind: "TName", name: nominal, args: [] } };
  }
  const suffix = sanitize(key);
  const typeName = `__wm_type_${suffix}`;
  const expr = `__wm_ref_${suffix}`;
  return {
    key,
    source: `${source}\ntype ${typeName} = ${
      checker.typeToString(type)
    };\ndeclare const ${expr}: ${typeName};`,
    expr,
    type: typeExprFromTsType(checker, type, "param"),
  };
}

function typeRefFromSource(key: string, source: string, typeExpr: string): JsTypeRef {
  const suffix = sanitize(key);
  const typeName = `__wm_type_${suffix}`;
  const expr = `__wm_ref_${suffix}`;
  return {
    key,
    source: `${source}\ntype ${typeName} = ${typeExpr};\ndeclare const ${expr}: ${typeName};`,
    expr,
  };
}

function constructReturnRef(
  key: string,
  source: string,
  ctorExpr: string,
  ref: JsTypeRef,
): JsTypeRef {
  const canonical = canonicalConstructorTypeRef(ref);
  if (canonical) return canonical;
  return returnTypeRef(key, source, `ReturnType<() => InstanceType<typeof ${ctorExpr}>>`);
}

function canonicalConstructorTypeRef(ref: JsTypeRef): JsTypeRef | undefined {
  if (ref.constructorTypeRef) return ref.constructorTypeRef;
  if (ref.key.startsWith("global-value:")) {
    const name = ref.key.slice("global-value:".length);
    return jsGlobalTypeRef(name);
  }
  const globalMember = /^global:(.+)\.([^.:]+):value$/.exec(ref.key);
  if (globalMember) {
    return jsGlobalMemberTypeRef(globalMember[1], globalMember[2]);
  }
  return undefined;
}

function propertyPath(base: string, path: string[]): string {
  return path.reduce((expr, part) => `${expr}[${JSON.stringify(part)}]`, base);
}

function sanitize(value: string): string {
  return value.replaceAll(/[^a-zA-Z0-9_]/g, "_");
}
