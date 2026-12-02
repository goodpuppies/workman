import { numericType } from "../numeric.ts";
import type {
  Binding,
  CtorDecl,
  Decl,
  Expr,
  JsonObjectField,
  MatchArm,
  Module,
  Param,
  Pattern,
  RecordExprItem,
  RecordFieldDecl,
  RecordPatternField,
} from "../ast.ts";
import { pathOf } from "../ast.ts";
import type { InferResult } from "../infer.ts";
import { basisCtorId, basisCtorJsName } from "../basis.ts";
import { type BindingFacts, resolveModuleBindingFacts } from "../binding_facts.ts";
import { diagnosticError } from "../diagnostic_model.ts";
import { gpuOnlyBindingIds } from "../gpu_host_boundary.ts";
import { resolveGpuFragmentSelections } from "../gpu_selection.ts";
import {
  type CompilerSemanticId,
  GPU_SEMANTIC_IDS,
  isBasisTypeNameId,
} from "../compiler_semantics.ts";
import { type NominalFacts, resolveModuleNominalFacts } from "../nominal_facts.ts";
import {
  type BindingId,
  CompilerIdAllocator,
  type CtorId,
  type StructureId,
  type TypeNameId,
} from "../ids.ts";
import type { MaterializedGpuArtifacts } from "../gpu_artifact.ts";
import { moduleId } from "../module_id.ts";
import { carrierInfo, peelCarrier } from "../infer/carriers.ts";
import { pipeInvocationPlan } from "../pipe_elaboration.ts";
import { prune, show, type Ty, type TypeEnv, typeInfoByName } from "../types.ts";
import type {
  CoreBinding,
  CoreCtorDecl,
  CoreDecl,
  CoreExpr,
  CoreJsonObjectField,
  CoreMatchArm,
  CoreModule,
  CorePattern,
  CoreRecordExprItem,
  CoreRecordFieldDecl,
  CoreRecordPatternField,
} from "./ast.ts";

type CoreLoweringContext = {
  target: "shared" | "host";
  types: Map<Expr, Ty>;
  patternTypes: Map<Pattern, Ty>;
  namespaceValues: ReadonlyMap<Expr, string>;
  typeEnv: TypeEnv;
  bindings?: BindingFacts;
  ids?: CompilerIdAllocator;
  gpuOnlyBindings: ReadonlySet<BindingId>;
  gpuOnlyTypeNames: ReadonlySet<TypeNameId>;
  selectedFragmentCalls: ReadonlySet<Extract<Expr, { kind: "Call" }>>;
  fragmentEnvironmentArguments: ReadonlyMap<Extract<Expr, { kind: "Call" }>, Expr>;
  materializedGpuArtifacts: MaterializedGpuArtifacts;
  gpuSemanticIds: ReadonlyMap<Expr, CompilerSemanticId>;
  nominalFacts?: NominalFacts;
  sourcePath: string;
  source: string;
  /** Declaring module path to local alias, for each user carrier an operator reached. */
  carrierModules: Map<string, string>;
};

export type CoreGpuHostBoundary = {
  gpuOnlyBindings: ReadonlySet<BindingId>;
  gpuOnlyTypeNames?: ReadonlySet<TypeNameId>;
  selectedFragmentCalls?: ReadonlySet<Extract<Expr, { kind: "Call" }>>;
  fragmentEnvironmentArguments?: ReadonlyMap<Extract<Expr, { kind: "Call" }>, Expr>;
  materializedGpuArtifacts?: MaterializedGpuArtifacts;
  nominalFacts?: NominalFacts;
};

export function coreFromSurface(
  module: Module,
  analysis?: InferResult,
  bindings?: BindingFacts,
  ids?: CompilerIdAllocator,
  gpuBoundary?: CoreGpuHostBoundary,
  sourceContext: { path: string; source: string } = { path: "<source>", source: "" },
): CoreModule {
  let resolvedBindings = bindings;
  let resolvedIds = ids;
  let resolvedBoundary = gpuBoundary;
  if (!resolvedBoundary && moduleContainsGpuLambda(module)) {
    resolvedIds ??= new CompilerIdAllocator();
    resolvedBindings ??= resolveModuleBindingFacts(module, resolvedIds);
    resolvedBoundary = {
      gpuOnlyBindings: gpuOnlyBindingIds([{ module, bindings: resolvedBindings }]),
      selectedFragmentCalls: analysis
        ? resolveGpuFragmentSelections([{
          moduleId: moduleId("<source>"),
          path: "<source>",
          module,
          result: analysis,
          bindings: resolvedBindings,
        }]).selectedCalls
        : undefined,
    };
  }
  let resolvedNominalFacts = resolvedBoundary?.nominalFacts;
  if (!resolvedNominalFacts && analysis) {
    resolvedIds ??= new CompilerIdAllocator();
    resolvedNominalFacts = resolveModuleNominalFacts(module, analysis, resolvedIds);
  }
  const context = analysis || resolvedBindings || resolvedBoundary || resolvedNominalFacts
    ? {
      target: "host" as const,
      types: analysis?.types ?? new Map<Expr, Ty>(),
      patternTypes: analysis?.facts.patternTypes ?? new Map<Pattern, Ty>(),
      namespaceValues: analysis?.facts.namespaceValues ?? new Map<Expr, string>(),
      typeEnv: analysis?.typeEnv ?? new Map(),
      bindings: resolvedBindings,
      ids: resolvedIds,
      gpuOnlyBindings: resolvedBoundary?.gpuOnlyBindings ?? new Set<BindingId>(),
      gpuOnlyTypeNames: resolvedBoundary?.gpuOnlyTypeNames ?? new Set<TypeNameId>(),
      selectedFragmentCalls: resolvedBoundary?.selectedFragmentCalls ??
        new Set<Extract<Expr, { kind: "Call" }>>(),
      fragmentEnvironmentArguments: resolvedBoundary?.fragmentEnvironmentArguments ?? new Map(),
      materializedGpuArtifacts: resolvedBoundary?.materializedGpuArtifacts ?? new Map(),
      gpuSemanticIds: new Map(
        [...(analysis?.facts.expressions ?? [])].flatMap(([expr, fact]) =>
          fact.origin?.semanticId ? [[expr, fact.origin.semanticId] as const] : []
        ),
      ),
      nominalFacts: resolvedNominalFacts,
      sourcePath: sourceContext.path,
      source: sourceContext.source,
      carrierModules: new Map<string, string>(),
    }
    : undefined;
  return lowerCoreModule(module, context);
}

/**
 * Elaborate surface Workman into the backend-neutral Core shared by host,
 * shader, and future native backends.
 *
 * Unlike {@link coreFromSurface}, this stage does not erase GPU declarations,
 * materialize shader references, or introduce host carrier machinery. Backend
 * policy belongs in a later lowering from this shared representation.
 */
export function sharedCoreFromSurface(
  module: Module,
  analysis: InferResult,
  bindings?: BindingFacts,
  ids?: CompilerIdAllocator,
  nominalFacts?: NominalFacts,
  sourceContext: { path: string; source: string } = { path: "<source>", source: "" },
): CoreModule {
  const resolvedIds = ids ?? new CompilerIdAllocator();
  const resolvedBindings = bindings ?? resolveModuleBindingFacts(module, resolvedIds);
  const resolvedNominalFacts = nominalFacts ??
    resolveModuleNominalFacts(module, analysis, resolvedIds);
  const context: CoreLoweringContext = {
    target: "shared",
    types: analysis.types,
    patternTypes: analysis.facts.patternTypes,
    namespaceValues: analysis.facts.namespaceValues,
    typeEnv: analysis.typeEnv,
    bindings: resolvedBindings,
    ids: resolvedIds,
    gpuOnlyBindings: new Set(),
    gpuOnlyTypeNames: new Set(),
    selectedFragmentCalls: new Set(),
    fragmentEnvironmentArguments: new Map(),
    materializedGpuArtifacts: new Map(),
    gpuSemanticIds: new Map(
      [...analysis.facts.expressions].flatMap(([expr, fact]) =>
        fact.origin?.semanticId ? [[expr, fact.origin.semanticId] as const] : []
      ),
    ),
    nominalFacts: resolvedNominalFacts,
    sourcePath: sourceContext.path,
    source: sourceContext.source,
    carrierModules: new Map(),
  };
  return lowerCoreModule(module, context);
}

function lowerCoreModule(module: Module, context?: CoreLoweringContext): CoreModule {
  const decls = module.decls.flatMap((decl) => {
    const lowered = coreDeclFromSurface(decl, context);
    return lowered ? [lowered] : [];
  });
  return {
    kind: "CoreModule",
    decls: [...(context?.target === "shared" ? [] : carrierImportDecls(context)), ...decls],
    node: module.node,
  };
}

/**
 * Bind a namespace for every user carrier an operator in this module reached.
 *
 * A lifted operator names its carrier's `map2` and `succeed`, and the module
 * using the operator need not have imported them, so the reference is bound
 * here rather than assumed to exist.
 */
function carrierImportDecls(context?: CoreLoweringContext): CoreDecl[] {
  if (!context) return [];
  return [...context.carrierModules].map(([path, alias]) => ({
    kind: "CoreImport" as const,
    path,
    clause: { kind: "Namespace" as const, alias },
    target: moduleId(path),
    carrierAlias: true as const,
  }));
}

function coreDeclFromSurface(
  decl: Decl,
  context?: CoreLoweringContext,
): CoreDecl | undefined {
  switch (decl.kind) {
    case "ImportDecl":
      return {
        kind: "CoreImport",
        path: decl.path,
        clause: decl.clause,
        exported: decl.exported,
        structureId: context?.bindings?.structureBinders.get(decl),
        node: decl.node,
      };
    case "ForeignTypeDecl":
      return {
        kind: "CoreType",
        exported: false,
        name: decl.name,
        params: Array.from({ length: decl.arity ?? 0 }, (_, index) => `a${index}`),
        ctors: [],
        node: decl.node,
      };
    case "JsImportDecl":
      return {
        kind: "CoreJsImport",
        clause: decl.clause,
        target: decl.target,
        bindingIds: decl.clause.kind === "Namespace"
          ? optionalItem(context?.bindings?.jsImportBinders.get(decl))
          : decl.clause.specs.flatMap((spec) =>
            optionalItem(context?.bindings?.jsImportBinders.get(spec))
          ),
        structureId: context?.bindings?.jsStructureBinders.get(decl),
        node: decl.node,
      };
    case "LetDecl": {
      const bindings = decl.bindings
        .filter((binding) => context?.target === "shared" || !isGpuOnlyBinding(binding, context))
        .map((binding) => coreBindingFromSurface(binding, context));
      if (bindings.length === 0) return undefined;
      return {
        kind: "CoreLet",
        exported: decl.exported,
        recursive: decl.recursive,
        bindings,
        node: decl.node,
      };
    }
    case "TypeDecl":
      // A `@basis-type` declaration names a built-in type, whose constructors the prelude defines.
      if (isBasisTypeNameId(context?.nominalFacts?.typeDeclarations.get(decl))) return undefined;
      if (
        context?.target !== "shared" && context?.gpuOnlyTypeNames.has(
          context.nominalFacts?.typeDeclarations.get(decl) as TypeNameId,
        )
      ) return undefined;
      return {
        kind: "CoreType",
        exported: decl.exported,
        name: decl.name,
        typeNameId: context?.nominalFacts?.typeDeclarations.get(decl),
        params: decl.params,
        ctors: decl.ctors.map((ctor) => coreCtorDeclFromSurface(ctor, context)),
        alias: decl.alias,
        node: decl.node,
      };
    case "RecordDecl": {
      const recordId = context?.nominalFacts?.recordDeclarations.get(decl);
      const canonical = decl.inline &&
        context?.nominalFacts?.records.find((record) => record.id === recordId);
      if (
        canonical && canonical.declaration !== decl &&
        (!context?.bindings || !context.bindings.recordConstructors.has(decl))
      ) return undefined;
      return {
        kind: "CoreRecord",
        exported: decl.exported,
        name: decl.name,
        constructorBindingId: context?.bindings?.recordConstructors.get(decl),
        typeNameId: context?.nominalFacts?.typeDeclarations.get(decl),
        recordId: context?.nominalFacts?.recordDeclarations.get(decl),
        params: decl.params,
        fields: (canonical ? canonical.declaration.fields : decl.fields).map(
          coreRecordFieldDeclFromSurface,
        ),
        node: decl.node,
      };
    }
  }
}

function optionalItem<T>(value: T | undefined): T[] {
  return value === undefined ? [] : [value];
}

function coreBindingFromSurface(binding: Binding, context?: CoreLoweringContext): CoreBinding {
  return {
    pattern: corePatternFromSurface(binding.pattern, context),
    annotation: binding.annotation,
    value: coreExprFromSurface(binding.value, context),
    node: binding.node,
  };
}

function coreCtorDeclFromSurface(
  decl: CtorDecl,
  context?: CoreLoweringContext,
): CoreCtorDecl {
  return {
    id: context?.nominalFacts?.constructorDeclarations.get(decl),
    name: decl.name,
    payload: coreCtorPayload(decl.args, decl.node),
    node: decl.node,
  };
}

function coreRecordFieldDeclFromSurface(decl: RecordFieldDecl): CoreRecordFieldDecl {
  return { name: decl.name, type: decl.type, node: decl.node };
}

function coreExprFromSurface(expr: Expr, context?: CoreLoweringContext): CoreExpr {
  switch (expr.kind) {
    case "Int":
      return {
        kind: "CoreInt",
        value: expr.value,
        ...integerDetails(expr, context?.types.get(expr)),
        node: expr.node,
      };
    case "Float": {
      // A Real32 constant is rounded once here, as an integer literal is at emission.
      const type = context?.types.get(expr);
      const selected = type && numericType(prune(type));
      const value = selected && selected.name === "Real32.Real"
        ? Math.fround(expr.value)
        : expr.value;
      return { kind: "CoreFloat", value, node: expr.node };
    }
    // Character typing is complete; host Core stores the single scalar as text.
    case "Char":
    case "String":
      return { kind: "CoreString", value: expr.value, node: expr.node };
    case "Bool":
      return { kind: "CoreBool", value: expr.value, node: expr.node };
    case "Void":
      return { kind: "CoreVoid", node: expr.node };
    case "Var": {
      const namespaceValue = context?.namespaceValues.get(expr);
      if (namespaceValue) {
        return desugarDottedVar(
          namespaceValue,
          expr.node,
          context?.bindings?.structureReferences.get(expr),
          { memberBindingId: context?.bindings?.references.get(expr) },
        );
      }
      const semanticId = context?.gpuSemanticIds.get(expr);
      if (semanticId) {
        if (context?.target === "shared") {
          return { kind: "CoreVar", name: expr.name, semanticId, node: expr.node };
        }
        if (
          semanticId === GPU_SEMANTIC_IDS.slang ||
          semanticId === GPU_SEMANTIC_IDS.glsl ||
          semanticId === GPU_SEMANTIC_IDS.callableName ||
          semanticId === GPU_SEMANTIC_IDS.wgsl ||
          semanticId === GPU_SEMANTIC_IDS.shaderSource ||
          semanticId === GPU_SEMANTIC_IDS.vertexEntryPoint ||
          semanticId === GPU_SEMANTIC_IDS.fragmentEntryPoint ||
          semanticId === GPU_SEMANTIC_IDS.artifactIdentity ||
          semanticId === GPU_SEMANTIC_IDS.uniformBinding ||
          semanticId === GPU_SEMANTIC_IDS.uniformByteLength ||
          semanticId === GPU_SEMANTIC_IDS.uniformBytes ||
          semanticId === GPU_SEMANTIC_IDS.texture2D ||
          semanticId === GPU_SEMANTIC_IDS.sampledTexture2D ||
          semanticId === GPU_SEMANTIC_IDS.renderTarget2D ||
          semanticId === GPU_SEMANTIC_IDS.nearestSampler ||
          semanticId === GPU_SEMANTIC_IDS.linearSampler ||
          semanticId === GPU_SEMANTIC_IDS.destroyTexture2D ||
          semanticId === GPU_SEMANTIC_IDS.bindGroupEntries ||
          semanticId === GPU_SEMANTIC_IDS.bindingCount ||
          semanticId === GPU_SEMANTIC_IDS.renderTargetView ||
          semanticId === GPU_SEMANTIC_IDS.validateRenderTarget
        ) return { kind: "CoreVar", name: expr.name, semanticId, node: expr.node };
        throw new Error(
          `compiler-owned GPU operation ${semanticId} reached host Core lowering before materialization`,
        );
      }
      const id = context?.bindings?.references.get(expr);
      const structureId = context?.bindings?.structureReferences.get(expr);
      const ctorId = context?.nominalFacts?.constructorReferences.get(expr);
      // A built-in constructor is the prelude's, even through a `@basis-type` module's namespace.
      if (ctorId !== undefined && basisCtorJsName(ctorId) !== undefined) {
        return { kind: "CoreVar", name: expr.name, ctorId, node: expr.node };
      }
      if (structureId !== undefined) {
        return desugarDottedVar(expr.name, expr.node, structureId, {
          memberBindingId: id,
          ctorId,
        });
      }
      if (ctorId !== undefined) {
        return { kind: "CoreVar", name: expr.name, ctorId, node: expr.node };
      }
      if (id !== undefined && context?.gpuOnlyBindings.has(id)) {
        throw diagnosticError(
          new Error(gpuOnlyHostReferenceMessage(expr.name)),
          expr.node,
          "gpu.fragment.host-call",
        );
      }
      return desugarDottedVar(
        expr.name,
        expr.node,
        id,
      );
    }
    case "Tuple":
      return {
        kind: "CoreTuple",
        items: expr.items.map((item) => coreExprFromSurface(item, context)),
        node: expr.node,
      };
    case "Record":
      return {
        kind: "CoreRecord",
        fields: expr.fields.map((field) => coreRecordExprItemFromSurface(field, context)),
        node: expr.node,
      };
    case "JsonObject":
      return {
        kind: "CoreJsonObject",
        fields: expr.fields.map((field) => coreJsonObjectFieldFromSurface(field, context)),
        node: expr.node,
      };
    case "JsonArray":
      return {
        kind: "CoreJsonArray",
        items: expr.items.map((item) => coreExprFromSurface(item, context)),
        node: expr.node,
      };
    case "FfiGet":
      throw new Error("unresolved FFI projection reached Core elaboration");
    case "FfiCall":
      throw new Error("unresolved FFI call reached Core elaboration");
    case "FfiBindingCall":
      throw new Error("unresolved FFI binding call reached Core elaboration");
    case "Lambda":
      if (
        context?.target !== "shared" &&
        expr.directives.some((directive) => directive.name === "gpu")
      ) {
        throw new Error(
          "GPU-only lambda reached host Core lowering before artifact materialization",
        );
      }
      return {
        kind: "CoreFn",
        ...(expr.directives.length > 0
          ? { directives: expr.directives.map((directive) => directive.name) }
          : {}),
        arms: [{
          pattern: coreLambdaParam(expr.params, context),
          body: coreExprFromSurface(expr.body, context),
          node: expr.node,
        }],
        node: expr.node,
      };
    case "Call":
      if (context?.selectedFragmentCalls.has(expr)) {
        const artifact = context.materializedGpuArtifacts.get(expr);
        if (artifact) {
          const environment = context.fragmentEnvironmentArguments.get(expr);
          return {
            kind: "CoreShaderRef",
            artifactId: artifact.id,
            ...(environment ? { environment: coreExprFromSurface(environment, context) } : {}),
            node: expr.node,
          };
        }
        throw new Error(
          "selected GPU fragment reached host Core lowering before artifact materialization",
        );
      }
      return {
        kind: "CoreApp",
        callee: coreExprFromSurface(expr.callee, context),
        arg: coreCallArg(expr.args, expr.node, context),
        node: expr.node,
      };
    case "If":
      return {
        kind: "CoreIf",
        cond: coreExprFromSurface(expr.cond, context),
        thenExpr: coreExprFromSurface(expr.thenExpr, context),
        elseExpr: coreExprFromSurface(expr.elseExpr, context),
        node: expr.node,
      };
    case "Match":
      return {
        kind: "CoreMatch",
        value: coreExprFromSurface(expr.value, context),
        arms: expr.arms.map((arm) => coreMatchArmFromSurface(arm, context)),
        node: expr.node,
      };
    case "Panic":
      return {
        kind: "CorePanic",
        message: coreExprFromSurface(expr.message, context),
        ...(expr.hole
          ? {
            hole: {
              path: context?.sourcePath ?? "<source>",
              lineText: context?.source.split(/\r?\n/)[(expr.node?.span.line ?? 1) - 1] ?? "",
              expectedType: context?.types.get(expr) ? show(context.types.get(expr)!) : "unknown",
            },
          }
          : {}),
        node: expr.node,
      };
    case "Block":
      if (expr.items.length === 0) return coreExprFromSurface(expr.result, context);
      {
        const items: (CoreDecl | CoreExpr)[] = [];
        for (const item of expr.items) {
          if (!isDecl(item)) {
            items.push(coreExprFromSurface(item, context));
            continue;
          }
          const lowered = coreDeclFromSurface(item, context);
          if (lowered) items.push(lowered);
        }
        if (items.length === 0) return coreExprFromSurface(expr.result, context);
        return {
          kind: "CoreBlock",
          items,
          result: coreExprFromSurface(expr.result, context),
          node: expr.node,
        };
      }
    case "Ascribed":
      return coreExprFromSurface(expr.value, context);
    case "Binary":
      {
        // Equality is never lifted (inferBinary).
        const binaryCarrier = context && context.target !== "shared" &&
          expr.op !== "==" && expr.op !== "!=" &&
          (loweringCarrier(context.types.get(expr.left), context) ??
            loweringCarrier(context.types.get(expr.right), context));
        if (binaryCarrier) return carrierLiftedBinary(expr, binaryCarrier, context!);
      }
      if ((expr.op === "&&" || expr.op === "||") && context?.target !== "shared") {
        return sequentialBooleanFromSurface(expr, context);
      }
      return {
        kind: "CoreApp",
        callee: numericOperator(expr.op, expr.left, context, "binary") ??
          { kind: "CoreVar", name: expr.op, node: expr.node },
        arg: {
          kind: "CoreTuple",
          items: [
            coreExprFromSurface(expr.left, context),
            coreExprFromSurface(expr.right, context),
          ],
          node: expr.node,
        },
        node: expr.node,
      };
    case "Unary":
      {
        const unaryCarrier = context && context.target !== "shared" &&
          loweringCarrier(context.types.get(expr.value), context);
        if (unaryCarrier) return carrierLiftedUnary(expr, unaryCarrier, context!);
      }
      return {
        kind: "CoreApp",
        callee: numericOperator(expr.op, expr.value, context, "unary") ??
          { kind: "CoreVar", name: expr.op, node: expr.node },
        arg: coreExprFromSurface(expr.value, context),
        node: expr.node,
      };
    case "Pipe":
      return corePipeFromSurface(expr, context);
  }
}

function coreLambdaParam(params: Param[], context?: CoreLoweringContext): CorePattern {
  if (params.length === 0) return { kind: "CorePVoid" };
  if (params.length === 1) return corePatternFromSurface(params[0].pattern, context);
  return {
    kind: "CorePTuple",
    items: params.map((param) => corePatternFromSurface(param.pattern, context)),
  };
}

function coreCallArg(args: Expr[], node: Expr["node"], context?: CoreLoweringContext): CoreExpr {
  if (args.length === 0) return { kind: "CoreVoid", node };
  if (args.length === 1) return coreExprFromSurface(args[0], context);
  return { kind: "CoreTuple", items: args.map((arg) => coreExprFromSurface(arg, context)), node };
}

function coreRecordExprItemFromSurface(
  field: RecordExprItem,
  context?: CoreLoweringContext,
): CoreRecordExprItem {
  if (field.kind === "Spread") {
    return {
      kind: "CoreRecordSpread",
      value: coreExprFromSurface(field.value, context),
      node: field.node,
    };
  }
  return {
    kind: "CoreRecordField",
    name: field.name,
    value: coreExprFromSurface(field.value, context),
    node: field.node,
  };
}

function coreJsonObjectFieldFromSurface(
  field: JsonObjectField,
  context?: CoreLoweringContext,
): CoreJsonObjectField {
  return { key: field.key, value: coreExprFromSurface(field.value, context), node: field.node };
}

function coreMatchArmFromSurface(arm: MatchArm, context?: CoreLoweringContext): CoreMatchArm {
  return {
    pattern: corePatternFromSurface(arm.pattern, context),
    body: coreExprFromSurface(arm.body, context),
    node: arm.node,
  };
}

function corePatternFromSurface(
  pattern: Pattern,
  context?: CoreLoweringContext,
): CorePattern {
  switch (pattern.kind) {
    case "PComputed":
      return {
        kind: "CorePComputed",
        value: coreExprFromSurface(pattern.value, context),
        node: pattern.node,
      };
    case "PWildcard":
      return { kind: "CorePWildcard", node: pattern.node };
    case "PVar":
      return {
        kind: "CorePVar",
        name: pattern.name,
        bindingId: context?.bindings?.binders.get(pattern),
        node: pattern.node,
      };
    case "PInt":
      return {
        kind: "CorePInt",
        value: pattern.value,
        ...integerDetails(pattern, context?.patternTypes.get(pattern)),
        node: pattern.node,
      };
    // Char and String keep distinct Surface types and share host equality checks.
    case "PChar":
    case "PString":
      return { kind: "CorePString", value: pattern.value, node: pattern.node };
    case "PBool":
      return { kind: "CorePBool", value: pattern.value, node: pattern.node };
    case "PVoid":
      return { kind: "CorePVoid", node: pattern.node };
    case "PPinned": {
      const id = context?.bindings?.references.get(pattern);
      const structureId = context?.bindings?.structureReferences.get(pattern);
      if (
        context?.target !== "shared" && id !== undefined && context?.gpuOnlyBindings.has(id)
      ) {
        throw diagnosticError(
          new Error(gpuOnlyHostReferenceMessage(pattern.name)),
          pattern.node,
          "gpu.fragment.host-call",
        );
      }
      return {
        kind: "CorePPinned",
        name: pattern.name,
        bindingId: id,
        rootBindingId: pathOf(pattern).qualifiers.length > 0 ? structureId ?? id : undefined,
        node: pattern.node,
      };
    }
    case "PTuple":
      return {
        kind: "CorePTuple",
        items: pattern.items.map((item) => corePatternFromSurface(item, context)),
        node: pattern.node,
      };
    case "PRecord":
      return {
        kind: "CorePRecord",
        fields: pattern.fields.map((field) => coreRecordPatternFieldFromSurface(field, context)),
        node: pattern.node,
      };
    case "PCtor":
      return {
        kind: "CorePCtor",
        name: pattern.name,
        ctorId: context?.nominalFacts?.constructorReferences.get(pattern),
        payload: coreCtorPatternPayload(pattern.args, pattern.node, context),
        node: pattern.node,
      };
    case "PAscribed":
      return corePatternFromSurface(pattern.pattern, context);
  }
}

function gpuOnlyHostReferenceMessage(name: string): string {
  return `GPU-only function \`${name}\` cannot be used by host code. Functions marked @gpu are not emitted as CPU-callable JavaScript. Pass it to Gpu.fragment(...) to create a shader artifact, or remove @gpu if the function should run on the CPU.`;
}

function isGpuOnlyBinding(binding: Binding, context?: CoreLoweringContext): boolean {
  if (binding.pattern.kind !== "PVar") return false;
  const id = context?.bindings?.binders.get(binding.pattern);
  return id !== undefined && context?.gpuOnlyBindings.has(id) === true;
}

function moduleContainsGpuLambda(module: Module): boolean {
  return module.decls.some(declContainsGpuLambda);
}

function declContainsGpuLambda(decl: Decl): boolean {
  return decl.kind === "LetDecl" &&
    decl.bindings.some((binding) => exprContainsGpuLambda(binding.value));
}

function exprContainsGpuLambda(expr: Expr): boolean {
  if (expr.kind === "Lambda") {
    return expr.directives.some((directive) => directive.name === "gpu") ||
      exprContainsGpuLambda(expr.body);
  }
  switch (expr.kind) {
    case "Tuple":
    case "JsonArray":
      return expr.items.some(exprContainsGpuLambda);
    case "Record":
    case "JsonObject":
      return expr.fields.some((field) => exprContainsGpuLambda(field.value));
    case "FfiGet":
      return exprContainsGpuLambda(expr.receiver);
    case "FfiCall":
      return exprContainsGpuLambda(expr.receiver) || expr.args.some(exprContainsGpuLambda);
    case "FfiBindingCall":
      return expr.args.some(exprContainsGpuLambda);
    case "Call":
      return exprContainsGpuLambda(expr.callee) || expr.args.some(exprContainsGpuLambda);
    case "If":
      return exprContainsGpuLambda(expr.cond) || exprContainsGpuLambda(expr.thenExpr) ||
        exprContainsGpuLambda(expr.elseExpr);
    case "Match":
      return exprContainsGpuLambda(expr.value) ||
        expr.arms.some((arm) => exprContainsGpuLambda(arm.body));
    case "Panic":
      return exprContainsGpuLambda(expr.message);
    case "Block":
      return expr.items.some((item) =>
        isDecl(item) ? declContainsGpuLambda(item) : exprContainsGpuLambda(item)
      ) || exprContainsGpuLambda(expr.result);
    case "Ascribed":
      return exprContainsGpuLambda(expr.value);
    case "Binary":
    case "Pipe":
      return exprContainsGpuLambda(expr.left) || exprContainsGpuLambda(expr.right);
    case "Unary":
      return exprContainsGpuLambda(expr.value);
    default:
      return false;
  }
}

function coreRecordPatternFieldFromSurface(
  field: RecordPatternField,
  context?: CoreLoweringContext,
): CoreRecordPatternField {
  return {
    name: field.name,
    pattern: corePatternFromSurface(field.pattern, context),
    node: field.node,
  };
}

function isDecl(value: Decl | Expr): value is Decl {
  return value.kind === "ImportDecl" || value.kind === "LetDecl" ||
    value.kind === "JsImportDecl" || value.kind === "TypeDecl" || value.kind === "RecordDecl" ||
    value.kind === "ForeignTypeDecl";
}

function coreCtorPayload(args: CtorDecl["args"], node: CtorDecl["node"]) {
  if (args.length === 0) return undefined;
  if (args.length === 1) return args[0];
  return { kind: "TTuple" as const, items: args, node };
}

function coreCtorPatternPayload(
  args: Pattern[],
  node: Pattern["node"],
  context?: CoreLoweringContext,
): CorePattern | undefined {
  if (args.length === 0) return undefined;
  if (args.length === 1) return corePatternFromSurface(args[0], context);
  return {
    kind: "CorePTuple",
    items: args.map((arg) => corePatternFromSurface(arg, context)),
    node,
  };
}

function corePipeFromSurface(
  pipe: Extract<Expr, { kind: "Pipe" }>,
  context?: CoreLoweringContext,
): CoreExpr {
  const invocation = pipeInvocationPlan(pipe);
  return {
    kind: "CoreApp",
    callee: coreExprFromSurface(invocation.callee, context),
    arg: coreCallArg([...invocation.args], pipe.node, context),
    node: pipe.node,
  };
}

/**
 * How one lifted operator reaches its carrier's members.
 *
 * `Result` is bound as a bare value by the basis, so it is named directly. A
 * user carrier is reached through a namespace bound for its declaring module.
 */
type LoweringCarrier = { namespace: string };

function loweringCarrier(
  type: Ty | undefined,
  context: CoreLoweringContext,
): LoweringCarrier | undefined {
  if (!type) return undefined;
  const info = carrierInfo(type, context.typeEnv);
  if (!info) return undefined;
  const modulePath = info.carrier?.modulePath;
  if (!modulePath) return { namespace: info.name };
  let alias = context.carrierModules.get(modulePath);
  if (!alias) {
    alias = `__wm_carrier_${context.carrierModules.size}`;
    context.carrierModules.set(modulePath, alias);
  }
  return { namespace: alias };
}

type OperatorHelpers = Readonly<{ binary: Readonly<Record<string, string>>; unary?: string }>;

const arithmetic = (prefix: string, ops: readonly string[], unary = true): OperatorHelpers => ({
  binary: Object.fromEntries(
    ops.map((
      op,
    ) => [
      op,
      `${prefix}_${
        {
          "+": "add",
          "-": "sub",
          "*": "mul",
          "/": "div",
          "%": "rem",
          "div": "div",
          "mod": "mod",
        }[op]
      }`,
    ]),
  ),
  ...(unary ? { unary: `${prefix}_neg` } : {}),
});

/**
 * Prelude helpers for the overloaded arithmetic operators by operand type (Appendix E): checked
 * integers panic on overflow, words wrap, Real32 rounds to single precision, and integer `%`
 * fails on a zero divisor. Real64 keeps the plain JS operators. Comparisons and equality keep
 * the plain operators for every type, since JS orders numbers and BigInts alike. Words have no
 * negation. The shared Core keeps the operator for backends with native numeric types.
 */
const NUMERIC_OPERATOR_HELPERS: Readonly<Record<string, OperatorHelpers>> = {
  "Int32.Int": arithmetic("__wm_i32", ["+", "-", "*", "%", "div", "mod"]),
  "Int64.Int": arithmetic("__wm_i64", ["+", "-", "*", "%", "div", "mod"]),
  "Word8.Word": arithmetic("__wm_w8", ["+", "-", "*", "%", "div", "mod"], false),
  "Word16.Word": arithmetic("__wm_w16", ["+", "-", "*", "%", "div", "mod"], false),
  "Word32.Word": arithmetic("__wm_w32", ["+", "-", "*", "%", "div", "mod"], false),
  "Word64.Word": arithmetic("__wm_w64", ["+", "-", "*", "%", "div", "mod"], false),
  "Real32.Real": arithmetic("__wm_f32", ["+", "-", "*", "/", "%"]),
};

function numericOperator(
  op: string,
  operand: Expr,
  context: CoreLoweringContext | undefined,
  arity: "binary" | "unary",
): CoreExpr | undefined {
  if (!context || context.target === "shared") return undefined;
  const type = context.types.get(operand);
  if (!type) return undefined;
  const selected = numericType(prune(peelCarrier(type, context.typeEnv)?.payload ?? type));
  const helpers = selected && NUMERIC_OPERATOR_HELPERS[selected.name];
  if (!helpers) return undefined;
  const helper = arity === "binary" ? helpers.binary[op] : op === "-" ? helpers.unary : undefined;
  return helper ? { kind: "CoreVar", name: helper, node: operand.node } : undefined;
}

/**
 * The Definition derives `andalso` and `orelse` from `if` (Appendix A), so the right operand runs only
 * when the left one doesn't decide the result, and it stays in tail position.
 */
function sequentialBooleanFromSurface(
  expr: Extract<Expr, { kind: "Binary" }>,
  context?: CoreLoweringContext,
): CoreExpr {
  const left = coreExprFromSurface(expr.left, context);
  const right = coreExprFromSurface(expr.right, context);
  const decided = (value: boolean): CoreExpr => ({ kind: "CoreBool", value, node: expr.node });
  return expr.op === "&&"
    ? { kind: "CoreIf", cond: left, thenExpr: right, elseExpr: decided(false), node: expr.node }
    : { kind: "CoreIf", cond: left, thenExpr: decided(true), elseExpr: right, node: expr.node };
}

function carrierLiftedBinary(
  expr: Extract<Expr, { kind: "Binary" }>,
  carrier: LoweringCarrier,
  context: CoreLoweringContext,
): CoreExpr {
  return {
    kind: "CoreApp",
    callee: desugarDottedVar(`${carrier.namespace}.map2`, expr.node),
    arg: {
      kind: "CoreTuple",
      items: [
        carrierOperandExpr(expr.left, carrier, context),
        carrierOperandExpr(expr.right, carrier, context),
        binaryOperatorFn(expr.op, expr.node, context, expr.left),
      ],
      node: expr.node,
    },
    node: expr.node,
  };
}

function carrierLiftedUnary(
  expr: Extract<Expr, { kind: "Unary" }>,
  carrier: LoweringCarrier,
  context: CoreLoweringContext,
): CoreExpr {
  return {
    kind: "CoreApp",
    callee: desugarDottedVar(`${carrier.namespace}.map`, expr.node),
    arg: {
      kind: "CoreTuple",
      items: [
        coreExprFromSurface(expr.value, context),
        unaryOperatorFn(expr.op, expr.node, context),
      ],
      node: expr.node,
    },
    node: expr.node,
  };
}

/** Inject a pure operand into the carrier; `Result` keeps its `Ok` constructor. */
function carrierOperandExpr(
  expr: Expr,
  carrier: LoweringCarrier,
  context: CoreLoweringContext,
): CoreExpr {
  const value = coreExprFromSurface(expr, context);
  if (carrierInfo(context.types.get(expr), context.typeEnv)) return value;
  if (carrier.namespace === "Result") {
    return {
      kind: "CoreApp",
      callee: {
        kind: "CoreVar",
        name: "Ok",
        ctorId: basisCtorId("Ok") as CtorId,
        node: expr.node,
      },
      arg: value,
      node: expr.node,
    };
  }
  return {
    kind: "CoreApp",
    callee: desugarDottedVar(`${carrier.namespace}.succeed`, expr.node),
    arg: value,
    node: expr.node,
  };
}

function binaryOperatorFn(
  op: string,
  node: Expr["node"],
  context: CoreLoweringContext,
  operand?: Expr,
): CoreExpr {
  const left = "__wm_left";
  const right = "__wm_right";
  const leftId = context.ids?.binding();
  const rightId = context.ids?.binding();
  return {
    kind: "CoreFn",
    arms: [{
      pattern: {
        kind: "CorePTuple",
        items: [
          { kind: "CorePVar", name: left, bindingId: leftId, node },
          { kind: "CorePVar", name: right, bindingId: rightId, node },
        ],
        node,
      },
      body: {
        kind: "CoreApp",
        callee: operand && (op === "div" || op === "mod")
          ? numericOperator(op, operand, context, "binary") ?? { kind: "CoreVar", name: op, node }
          : { kind: "CoreVar", name: op, node },
        arg: {
          kind: "CoreTuple",
          items: [
            { kind: "CoreVar", name: left, bindingId: leftId, node },
            { kind: "CoreVar", name: right, bindingId: rightId, node },
          ],
          node,
        },
        node,
      },
      node,
    }],
    node,
  };
}

function unaryOperatorFn(
  op: string,
  node: Expr["node"],
  context: CoreLoweringContext,
): CoreExpr {
  const value = "__wm_value";
  const valueId = context.ids?.binding();
  return {
    kind: "CoreFn",
    arms: [{
      pattern: { kind: "CorePVar", name: value, bindingId: valueId, node },
      body: {
        kind: "CoreApp",
        callee: { kind: "CoreVar", name: op, node },
        arg: { kind: "CoreVar", name: value, bindingId: valueId, node },
        node,
      },
      node,
    }],
    node,
  };
}

function desugarDottedVar(
  name: string,
  node: Expr["node"],
  bindingId?: BindingId | StructureId,
  member?: { memberBindingId?: BindingId; ctorId?: CtorId },
): CoreExpr {
  const parts = name.split(".");
  if (parts.length === 1) {
    return { kind: "CoreVar", name, bindingId, node };
  }
  // Desugar r.bottomRight.x into (((r).bottomRight).x)
  let result: CoreExpr = { kind: "CoreVar", name: parts[0], bindingId, node };
  for (let i = 1; i < parts.length; i++) {
    result = {
      kind: "CoreRecordAccess",
      record: result,
      field: parts[i],
      ...(i === parts.length - 1 ? member : undefined),
      node,
    };
  }
  return result;
}

/** Preserve the selected semantic type and any magnitude that Number cannot store exactly. */
function integerDetails(literal: { exact?: string }, type?: Ty) {
  const selected = type && numericType(prune(type));
  return {
    ...(literal.exact === undefined ? {} : { exact: literal.exact }),
    ...(selected?.id === undefined ? {} : { numericType: selected.name }),
  };
}
