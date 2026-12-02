import type { Expr, TypeExpr } from "../../ast.ts";
import { inheritCallableSafety } from "../callable_safety.ts";
import { inheritReceiverSafety } from "../receiver_safety.ts";
import { diagnosticError } from "../../diagnostic_model.ts";
import type { InferResult } from "../../infer.ts";
import { recordExprFact, resolveFfiFact } from "../../infer/type_facts.ts";
import { constrainAt, sourceForFfiConstraint } from "../../infer/provenance.ts";
import { prune, Real64Ty, solveFfi, type Ty, typeFromAst, unify } from "../../types.ts";
import { foreignTypeInfo } from "../../infer/decl.ts";
import { TypeMismatchError } from "../../type_diff.ts";
import type { ResolveOptions } from "./types.ts";
import { rewriteExprCalls } from "../receiver/rewrite_expr.ts";
import {
  foreignReceiver,
  foreignTypeRefLookup,
  inferredType,
  knownTyToTypeExpr,
  typeExprKey,
} from "./receiver_models.ts";
import {
  addVariants,
  callArgHint,
  type FfiBinding,
  type FfiElaboration,
  ffiOverloadMessage,
  type FfiVariant,
  isArrayLikeTypeName,
  memberVariants,
  refsForCallbackArg,
  selectVariant,
} from "../shared.ts";
import {
  instantiateJsTypeRef,
  jsGlobalTypeRef,
  type JsMemberType,
  jsRefCall,
  jsRefDeepCall,
  type JsTypeRef,
} from "../reflect/types.ts";
import {
  callArgHintForReflection,
  contextualFfiFunctionArity,
} from "./delayed_reflection_hints.ts";

type ResolveExpr = (
  expr: Expr,
  ffi: FfiElaboration,
  result: InferResult,
  selected: Set<string>,
  options: ResolveOptions,
  valueRefs: Map<string, JsTypeRef>,
) => Expr;

export function materializeReceiverProperty(
  original: Extract<Expr, { kind: "FfiGet" }>,
  receiver: Expr,
  path: string[],
  receiverType: TypeExpr,
  member: JsMemberType,
  surfaceName: string,
  bindings: Map<string, FfiBinding>,
  foreignTypeRefs: Map<string, JsTypeRef>,
  result: InferResult,
  selected: Set<string>,
  fallible = true,
): Expr {
  const variants = memberVariants(member).map((variant) =>
    inheritReceiverSafety({
      type: variant.type,
      receiverType,
      resultRef: variant.resultRef,
      callbackParamRefs: variant.callbackParamRefs,
    }, fallible)
  );
  rememberVariantForeignTypeRefs(variants, foreignTypeRefs);
  addVariants(
    bindings,
    surfaceName,
    path.at(-1) ?? "call",
    { kind: "JsReceiver", path },
    variants,
    fallible,
    original.node,
  );
  const bindingVariants = bindings.get(surfaceName)?.variants ?? [];
  const expectedFunction = contextualFunctionType(original, result);
  const soleType = bindingVariants.length === 1 ? bindingVariants[0].type : undefined;
  const methodParams = soleType?.kind === "TFn" ? soleType.params : undefined;
  if (expectedFunction || methodParams) {
    const argTypes = expectedFunction
      ? expectedFunction.params.map(knownTyToTypeExpr)
      : methodParams!;
    const args = argTypes.map((_, index) => ({
      kind: "Var" as const,
      name: `__wm_js_arg_${index}`,
    }));
    const variant = selectVariant(bindingVariants, args, argTypes);
    if (!variant || variant.type.kind !== "TFn") {
      throw diagnosticError(
        new Error(ffiOverloadMessage(path.join("."), bindingVariants, args)),
        original.node,
      );
    }
    const variantType = variant.type;
    const contextualType: TypeExpr = {
      ...variantType,
      params: argTypes.map((type, index) => type ?? variantType.params[index]),
    };
    solveReflectedFfiFunctionValue(original, variant, contextualType, result);
    selected.add(variant.internalName);
    return {
      kind: "Lambda",
      params: args.map((arg, index) => ({
        pattern: { kind: "PVar", name: arg.name },
        annotation: argTypes[index],
      })),
      directives: [],
      body: {
        kind: "Call",
        callee: { kind: "Var", name: variant.internalName },
        args: [receiver, ...args],
      },
      node: original.node,
    };
  }
  if (
    bindingVariants.length > 1 &&
    bindingVariants.every((variant) => variant.type.kind === "TFn")
  ) {
    throw diagnosticError(
      new Error(
        `cannot determine JS FFI overload for ${path.join(".")} as a first-class function`,
      ),
      original.node,
    );
  }
  const variant = selectVariant(bindingVariants, []);
  if (!variant) return { kind: "FfiGet", receiver, path };
  solveReflectedFfiValue(original, variant, result);
  selected.add(variant.internalName);
  return {
    kind: "Call",
    callee: { kind: "Var", name: variant.internalName },
    args: [receiver],
    node: original.node,
  };
}

function contextualFunctionType(
  original: Expr,
  result: InferResult,
) {
  const inferred = inferredType(result, original);
  const placeholder = inferred ? prune(inferred) : undefined;
  if (placeholder?.tag !== "ffi") return undefined;
  return placeholder.constraints
    ?.map(prune)
    .find((constraint): constraint is Extract<typeof constraint, { tag: "fn" }> =>
      constraint.tag === "fn" && constraint.params.every(isConcreteContextType)
    );
}

function isConcreteContextType(type: Ty): boolean {
  const target = prune(type);
  switch (target.tag) {
    case "var":
    case "ffi":
    case "struct":
      return false;
    case "prim":
      return true;
    case "fn":
      return target.params.every(isConcreteContextType) && isConcreteContextType(target.result);
    case "tuple":
      return target.items.every(isConcreteContextType);
    case "named":
      return target.args.every(isConcreteContextType);
  }
}

function solveReflectedFfiFunctionValue(
  original: Expr,
  variant: FfiVariant,
  contextualType: TypeExpr,
  result: InferResult,
): void {
  const inferred = inferredType(result, original);
  const placeholder = inferred ? prune(inferred) : undefined;
  if (placeholder?.tag !== "ffi") return;
  const materializedType = materializeReflectedType(contextualType, result);
  if (!materializedType) return;
  try {
    solveReflectedFfiConstraints(placeholder, materializedType, original, contextualType);
  } catch (error) {
    throwReflectedSolveDiagnostic(error, result);
  }
  resolveFfiFact(result.facts, placeholder.id, materializedType);
  recordExprFact(result.facts, original, {
    subject: "ffi-reflected",
    instantiated: inferred,
    origin: { source: "reflected-ffi", name: variant.internalName },
  });
}

function throwReflectedSolveDiagnostic(
  error: unknown,
  result: InferResult,
): never {
  if (error instanceof TypeMismatchError) {
    throwForeignDottedProjectionDiagnostic(error, result);
  }
  throw error;
}

function solveReflectedFfiConstraints(
  placeholder: Ty,
  reflected: Ty,
  original: Expr,
  returnType?: TypeExpr,
  wrapped = false,
): void {
  solveFfi(placeholder, reflected, (actual, required) => {
    try {
      unify(actual, required);
    } catch (error) {
      if (
        error instanceof TypeMismatchError && !isForeignStructuralMismatch(error.left, error.right)
      ) {
        const origin = {
          message: `${describeFfiOriginal(original)} ${wrapped ? "success value" : "return type"}`,
          node: returnType?.node ?? original.node,
          span: returnType?.node?.span ?? original.node?.span,
        };
        const requiredSource = sourceForFfiConstraint(placeholder, required, original.node);
        const infix = requiredSource?.infix;
        constrainAt(required, actual, original, undefined, [], undefined, {
          ...(infix?.origin ?? origin),
          primary: true,
        }, {
          sources: {
            left: requiredSource,
            right: { origin, type: actual },
          },
          primarySource: infix ? "expression" : "right",
          context: infix
            ? () => `operator ${infix.operator} operands must have compatible types`
            : undefined,
          premise: {
            rule: "Ffi.ReflectedResult",
            role: "reflected result and its use have compatible types",
            subject: infix ? `operator ${infix.operator}` : describeFfiOriginal(original),
            leftRole: "use constraint",
            rightRole: "reflected result",
          },
        });
      }
      throw error;
    }
  });
}

// Keep foreign record-projection failures on their dedicated member-access diagnostic path.
function isForeignStructuralMismatch(left: Ty, right: Ty): boolean {
  const l = prune(left);
  const r = prune(right);
  return l.tag === "named" && l.foreign === true && r.tag === "struct" ||
    r.tag === "named" && r.foreign === true && l.tag === "struct";
}

function describeFfiOriginal(original: Expr): string {
  if (original.kind === "FfiGet" || original.kind === "FfiCall") {
    const receiver = original.receiver.kind === "Var" ? `${original.receiver.name}:>.` : "JS.";
    const call = original.kind === "FfiCall" ? "()" : "";
    return `${receiver}${original.path.join(".")}${call}`;
  }
  if (original.kind === "FfiBindingCall") return `JS call ${original.name}`;
  return "JS member access";
}

function throwForeignDottedProjectionDiagnostic(error: unknown, result: InferResult): never {
  if (error instanceof TypeMismatchError) {
    const left = prune(error.left);
    const right = prune(error.right);
    const foreign = left.tag === "named" && left.foreign
      ? left
      : right.tag === "named" && right.foreign
      ? right
      : undefined;
    const structural = left.tag === "struct" ? left : right.tag === "struct" ? right : undefined;
    if (foreign && structural) {
      const projection = result.facts.dottedProjections.find((fact) =>
        prune(fact.receiverType) === structural
      );
      if (projection) {
        throw diagnosticError(
          new Error(
            `${foreign.name} is a JavaScript value; use ${projection.receiver} :> .${projection.field} for member access`,
          ),
          projection.expression.node,
          "ffi.local-member-pipe-required",
        );
      }
    }
  }
  throw error;
}

export function materializeReceiverCall(
  original: Extract<Expr, { kind: "FfiCall" }>,
  receiver: Expr,
  path: string[],
  args: Expr[],
  receiverType: TypeExpr,
  member: JsMemberType,
  surfaceName: string,
  ffi: FfiElaboration,
  result: InferResult,
  selected: Set<string>,
  options: ResolveOptions,
  valueRefs: Map<string, JsTypeRef>,
  resolveExpr: ResolveExpr,
  fallible = true,
): Expr {
  const argTypes = args.map((arg) => {
    const type = inferredType(result, arg);
    return type ? knownTyToTypeExpr(type) : undefined;
  });
  const variants = memberVariants(member).map((variant) =>
    inheritReceiverSafety(
      inheritCallableSafety({
        type: resolveTypeVarsFromArgs(
          resolveArrayLikeParams(variant.type, argTypes),
          argTypes,
        ),
        receiverType,
        resultRef: variant.resultRef,
        callbackParamRefs: variant.callbackParamRefs,
      }, fallible),
      fallible,
    )
  );
  rememberVariantForeignTypeRefs(variants, ffi.foreignTypeRefs);
  addVariants(
    ffi.bindings,
    surfaceName,
    path.at(-1) ?? "call",
    { kind: "JsReceiver", path },
    variants,
    fallible,
    original.node,
  );
  const bindingVariants = ffi.bindings.get(surfaceName)?.variants ?? [];
  const contextualArity = contextualFfiFunctionArity(original, result);
  const hasSaturatedVariant = bindingVariants.some((candidate) =>
    receiverVisibleArity(candidate) === args.length
  );
  const partialArity = !hasSaturatedVariant && contextualArity && contextualArity > 0
    ? contextualArity
    : undefined;
  const partialArgs = partialArity
    ? Array.from({ length: partialArity }, (_, index) => ({
      kind: "Var" as const,
      name: `__wm_partial_arg_${index}`,
    }))
    : [];
  const selectionArgs = [...args, ...partialArgs];
  const selectionArgTypes = [...argTypes, ...partialArgs.map(() => undefined)];
  const partialCandidates = partialArity
    ? bindingVariants.filter((candidate) =>
      receiverVisibleArity(candidate) === selectionArgs.length
    )
    : [];
  if (partialArity && partialCandidates.length !== 1) {
    throw diagnosticError(
      new Error(
        `cannot determine one JS FFI overload for partial ${
          path.join(".")
        } with ${args.length} supplied and ${partialArity} remaining arguments`,
      ),
      original.node,
    );
  }
  const variant = partialCandidates[0] ??
    selectVariant(bindingVariants, selectionArgs, selectionArgTypes);
  if (!variant) {
    throw diagnosticError(
      new Error(receiverOverloadMessage(path.join("."), variants, args.length)),
      original.node,
    );
  }
  if (partialArity) {
    if (variant.type.kind !== "TFn") {
      throw diagnosticError(
        new Error(`cannot partially apply non-function JS FFI member ${path.join(".")}`),
        original.node,
      );
    }
    const remainingType: TypeExpr = {
      kind: "TFn",
      params: variant.type.params.slice(args.length),
      result: variant.type.result,
    };
    solveReflectedFfiFunctionValue(original, variant, remainingType, result);
    selected.add(variant.internalName);
    return materializePartialReceiverCall(
      original,
      receiver,
      args,
      receiverType,
      variant,
      partialArgs,
      ffi,
      result,
      selected,
      options,
      valueRefs,
      resolveExpr,
    );
  }
  solveReflectedFfiValue(original, variant, result);
  selected.add(variant.internalName);
  return {
    kind: "Call",
    callee: {
      kind: "Var",
      name: variant.internalName,
      sourceName: path.join("."),
      node: original.node,
    },
    args: [
      receiver,
      ...args.map((arg, index) =>
        resolveDelayedCallArg(
          arg,
          index,
          variant,
          ffi,
          result,
          selected,
          options,
          valueRefs,
          resolveExpr,
        )
      ),
    ],
    node: original.node,
  };
}

function materializePartialReceiverCall(
  original: Extract<Expr, { kind: "FfiCall" }>,
  receiver: Expr,
  args: Expr[],
  receiverType: TypeExpr,
  variant: FfiVariant,
  partialArgs: Extract<Expr, { kind: "Var" }>[],
  ffi: FfiElaboration,
  result: InferResult,
  selected: Set<string>,
  options: ResolveOptions,
  valueRefs: Map<string, JsTypeRef>,
  resolveExpr: ResolveExpr,
): Expr {
  if (variant.type.kind !== "TFn") return original;
  const inferred = inferredType(result, original);
  const placeholder = inferred ? prune(inferred) : undefined;
  const suffix = placeholder?.tag === "ffi" ? placeholder.id : 0;
  const captureNames = [
    `__wm_partial_receiver_${suffix}`,
    ...args.map((_, index) => `__wm_partial_supplied_${suffix}_${index}`),
  ];
  const captureTypes = [receiverType, ...variant.type.params.slice(0, args.length)];
  const captured = captureNames.map((name) => ({ kind: "Var" as const, name }));
  const resolvedArgs = args.map((arg, index) =>
    resolveDelayedCallArg(
      arg,
      index,
      variant,
      ffi,
      result,
      selected,
      options,
      valueRefs,
      resolveExpr,
    )
  );
  const missingTypes = variant.type.params.slice(args.length);
  const boundCall: Expr = {
    kind: "Call",
    callee: { kind: "Var", name: variant.internalName },
    args: [...captured, ...partialArgs],
    node: original.node,
  };
  const partial: Expr = {
    kind: "Lambda",
    params: partialArgs.map((arg, index) => ({
      pattern: { kind: "PVar", name: arg.name },
      annotation: missingTypes[index],
    })),
    directives: [],
    body: boundCall,
    node: original.node,
  };
  return {
    kind: "Call",
    callee: {
      kind: "Lambda",
      params: captured.map((arg, index) => ({
        pattern: { kind: "PVar", name: arg.name },
        annotation: captureTypes[index],
      })),
      directives: [],
      body: partial,
      node: original.node,
    },
    args: [receiver, ...resolvedArgs],
    node: original.node,
  };
}

export function materializeBindingCall(
  original: Extract<Expr, { kind: "FfiBindingCall" }>,
  args: Expr[],
  ffi: FfiElaboration,
  result: InferResult,
  selected: Set<string>,
  options: ResolveOptions,
  valueRefs: Map<string, JsTypeRef>,
  resolveExpr: ResolveExpr,
): Expr {
  const binding = ffi.bindings.get(original.name);
  if (!binding) {
    throw diagnosticError(new Error(`unknown JS FFI binding ${original.name}`), original.node);
  }
  contextualizeBindingCallInputs(original, ffi, result);
  args = args.map((arg) =>
    arg.kind === "Lambda" ? resolveExpr(arg, ffi, result, selected, options, valueRefs) : arg
  );
  const argTypes = args.map((arg) => {
    const type = inferredType(result, arg);
    return type ? knownTyToTypeExpr(type) : undefined;
  });
  addResolvedArrayLikeVariants(binding, argTypes, ffi.bindings);
  let variant = selectVariant(binding.variants, args, argTypes);
  if (!variant) {
    throw diagnosticError(
      new Error(ffiOverloadMessage(original.name, binding.variants, args)),
      original.node,
    );
  }
  variant = specializeReflectedBindingCall(binding, variant, args, ffi, result, options);
  if (!variant) return original;
  variant = specializeDeepBindingCall(binding, variant, args, ffi);
  solveReflectedFfiValue(original, variant, result);
  selected.add(variant.internalName);
  return {
    kind: "Call",
    callee: {
      kind: "Var",
      name: variant.internalName,
      sourceName: original.name,
      node: original.node,
    },
    args: args.map((arg, index) =>
      resolveDelayedCallArg(
        arg,
        index,
        variant,
        ffi,
        result,
        selected,
        options,
        valueRefs,
        resolveExpr,
      )
    ),
    node: original.node,
  };
}

export function solveBindingCallType(
  original: Extract<Expr, { kind: "FfiBindingCall" }>,
  args: Expr[],
  ffi: FfiElaboration,
  result: InferResult,
): void {
  const binding = ffi.bindings.get(original.name);
  if (!binding) return;
  const argTypes = args.map((arg) => {
    const type = inferredType(result, arg);
    return type ? knownTyToTypeExpr(type) : undefined;
  });
  if (binding.variants.length > 1 && argTypes.some((type) => !type)) return;
  addResolvedArrayLikeVariants(binding, argTypes, ffi.bindings);
  let variant = selectVariant(binding.variants, args, argTypes);
  if (!variant) return;
  variant = specializeReflectedBindingCall(binding, variant, args, ffi, result);
  if (!variant) return;
  variant = specializeDeepBindingCall(binding, variant, args, ffi);
  solveReflectedFfiValue(original, variant, result);
}

/** Supply TS's contextual input types before resolving an inline callback body. */
export function contextualizeBindingCallInputs(
  original: Extract<Expr, { kind: "FfiBindingCall" }>,
  ffi: FfiElaboration,
  result: InferResult,
): void {
  const binding = ffi.bindings.get(original.name);
  if (!binding) return;
  const argTypes = original.args.map((arg) => {
    const type = inferredType(result, arg);
    return type ? knownTyToTypeExpr(type) : undefined;
  });
  const seed = selectVariant(binding.variants, original.args, argTypes);
  if (!seed?.callRef) return;
  const variant = specializeReflectedBindingCall(
    binding,
    seed,
    original.args,
    ffi,
    result,
    undefined,
    true,
  );
  if (!variant) return;
  contextualizeCallbackInputs(original.args, variant.callbackParamRefs, result);
}

export function contextualizeCallbackInputs(
  args: Expr[],
  callbacks: FfiVariant["callbackParamRefs"],
  result: InferResult,
): void {
  for (const callback of callbacks ?? []) {
    const arg = args[callback.argIndex];
    if (arg?.kind !== "Lambda") continue;
    const inferred = inferredType(result, arg);
    const type = inferred ? prune(inferred) : undefined;
    if (type?.tag !== "fn") continue;
    const domain = type.params.length === 1 ? prune(type.params[0]) : undefined;
    const params = domain?.tag === "tuple" ? domain.items : type.params;
    for (const [index, ref] of callback.params.entries()) {
      if (!params[index] || !ref.type) continue;
      if (ref.type.kind === "TName" && ref.type.name === "Js.Value") continue;
      const reflected = materializeReflectedType(ref.type, result);
      if (reflected) unify(params[index], reflected);
    }
  }
}

function specializeReflectedBindingCall(
  binding: FfiBinding,
  variant: FfiVariant,
  args: Expr[],
  ffi: FfiElaboration,
  result: InferResult,
  options?: ResolveOptions,
  contextOnly = false,
): FfiVariant | undefined {
  if (!variant.callRef || variant.deep) return variant;
  // A computed numeric argument supplies the same JS number evidence as a literal.
  // Resolve only undecided variables here; concrete WM integers keep their own types.
  for (const arg of args) {
    const inferred = inferredType(result, arg);
    const type = inferred ? prune(inferred) : undefined;
    if (type?.tag === "var" && type.numeric) unify(type, Real64Ty);
  }
  const foreignRefs = foreignTypeRefLookup(ffi.foreignTypeRefs, options?.foreignTypeRefs);
  const usesGeneric = (type: TypeExpr): boolean => {
    if (type.kind === "TName") {
      return !!foreignRefs.get(type.name)?.generic || type.args.some(usesGeneric);
    }
    if (type.kind === "TTuple") return type.items.some(usesGeneric);
    if (type.kind === "TFn") return type.params.some(usesGeneric) || usesGeneric(type.result);
    return false;
  };
  const genericCall = variant.genericCall || usesGeneric(variant.type);
  // Do not commit a discovery signature while a native call/callback still
  // supplies evidence. The existing finite staging passes revisit the obligation.
  if (
    usesGeneric(variant.type) && args.some((arg) => {
      if (arg.kind === "Lambda" || arg.kind === "Int" || arg.kind === "Float") return false;
      const inferred = inferredType(result, arg);
      const type = inferred ? prune(inferred) : undefined;
      return !type || type.tag === "ffi" || type.tag === "var";
    })
  ) return undefined;
  const hints = args.map((arg) => {
    // A tag such as "TimeoutError" selects a TS overload; widening it to a
    // primitive string receiver ref changes the meaning of the synthetic call.
    const literal = callArgHint(arg);
    if (literal.kind === "string" || literal.kind === "number") return literal;
    const inferred = inferredType(result, arg);
    const foreign = inferred ? foreignReceiver(inferred, foreignRefs) : undefined;
    if (foreign) return { kind: "ref" as const, ref: foreign.ref, type: foreign.type };
    const known = inferred ? knownTyToTypeExpr(inferred) : undefined;
    if (known?.kind === "TName" && known.args.length === 0) {
      const ref = foreignRefs.get(known.name);
      if (ref) return { kind: "ref" as const, ref, type: known };
    }
    const hint = callArgHintForReflection(arg, result);
    if (hint.kind === "function" && hint.resultType?.kind === "TName") {
      const ref = foreignRefs.get(hint.resultType.name);
      const instance = ref ? instantiateJsTypeRef(ref, hint.resultType, foreignRefs) : undefined;
      if (instance) return { ...hint, resultRef: instance };
    }
    return hint;
  });
  if (
    !contextOnly && genericCall &&
    hints.some((hint) => hint.kind === "function" && !hint.resultType)
  ) return undefined;
  if (
    hints.length > 0 &&
    !hints.some((hint) =>
      hint.kind === "ref" ||
      // A scalar can instantiate a TS generic even when the discovery type no
      // longer contains a nominal generic constructor.
      genericCall &&
        (hint.kind === "string" || hint.kind === "number") ||
      hint.kind === "function" && hint.resultType
    )
  ) return variant;
  const reflected = jsRefCall(variant.callRef, hints);
  const reflectedVariant = reflected ? memberVariants(reflected)[0] : undefined;
  const concrete = reflectedVariant
    ? inheritReceiverSafety(
      inheritCallableSafety(reflectedVariant, variant.fallible),
      variant.fallible,
    )
    : undefined;
  if (!concrete) return variant;
  const type = concrete.type;
  const existing = findVariantByType(binding, variant.fallible ? fallibleTypeKey(type) : type);
  if (existing) return existing;
  rememberVariantForeignTypeRefs([concrete], ffi.foreignTypeRefs);
  rememberMaterializedForeignTypes(concrete.resultRef, result);
  addVariants(
    ffi.bindings,
    binding.surfaceName,
    variant.memberName,
    variant.target,
    [{
      ...concrete,
      callRef: variant.callRef,
    }],
    variant.fallible,
    variant.node,
  );
  return binding.variants.at(-1) ?? variant;
}

function rememberMaterializedForeignTypes(ref: JsTypeRef | undefined, result: InferResult): void {
  for (const nested of ref?.nestedTypeRefs ?? []) {
    const type = nested.type;
    if (type?.kind !== "TName" || type.args.length !== 0 || result.typeEnv.has(type.name)) continue;
    result.typeEnv.set(type.name, foreignTypeInfo(type.name, nested.key, 0));
  }
}

function specializeDeepBindingCall(
  binding: FfiBinding,
  variant: FfiVariant,
  args: Expr[],
  ffi: FfiElaboration,
): FfiVariant {
  if (!variant.deep || !variant.callRef) return variant;
  const reflected = jsRefDeepCall(variant.callRef, args);
  if (!reflected) return variant;
  ffi.deepRecords ??= new Map();
  for (const record of reflected.records) ffi.deepRecords.set(record.name, record);
  const base = variant.fallible ? unwrapFallibleType(variant.type) : variant.type;
  const type = replaceCallResult(base, reflected.type);
  const existing = findVariantByType(binding, variant.fallible ? fallibleTypeKey(type) : type);
  if (existing) return existing;
  addVariants(
    ffi.bindings,
    binding.surfaceName,
    variant.memberName,
    variant.target,
    [{
      type,
      receiverType: variant.receiverType,
      resultRef: variant.resultRef,
      callRef: variant.callRef,
      callbackParamRefs: variant.callbackParamRefs,
      deep: true,
    }],
    variant.fallible,
    variant.node,
  );
  return binding.variants.at(-1) ?? variant;
}

function receiverOverloadMessage(
  name: string,
  variants: { type: TypeExpr }[],
  visibleArgCount: number,
): string {
  const arities = [...new Set(variants.map(receiverVisibleArity).filter(isNumber))].sort();
  return `cannot determine JS FFI overload for ${name} with ${visibleArgCount} arguments${
    arities.length ? `; available arities: ${arities.join(", ")}` : ""
  }`;
}

function receiverVisibleArity(variant: { type: TypeExpr }): number | undefined {
  return variant.type.kind === "TFn" ? variant.type.params.length : 0;
}

function isNumber(value: number | undefined): value is number {
  return typeof value === "number";
}

function findVariantByType(binding: FfiBinding, type: TypeExpr): FfiVariant | undefined {
  const key = typeExprKey(type);
  return binding.variants.find((variant) => typeExprKey(variant.type) === key);
}

function replaceCallResult(type: TypeExpr, result: TypeExpr): TypeExpr {
  if (type.kind === "TFn") return { ...type, result };
  return result;
}

function addResolvedArrayLikeVariants(
  binding: FfiBinding,
  argTypes: (TypeExpr | undefined)[],
  bindings: Map<string, FfiBinding>,
) {
  const existing = new Set(binding.variants.map((variant) => typeExprKey(variant.type)));
  for (const variant of [...binding.variants]) {
    const base = variant.fallible ? unwrapFallibleType(variant.type) : variant.type;
    const type = resolveArrayLikeParams(base, argTypes);
    const key = typeExprKey(variant.fallible ? fallibleTypeKey(type) : type);
    if (existing.has(key)) continue;
    addVariants(
      bindings,
      binding.surfaceName,
      variant.memberName,
      variant.target,
      [{
        type,
        receiverType: variant.receiverType,
        resultRef: variant.resultRef,
        callRef: variant.callRef,
        callbackParamRefs: variant.callbackParamRefs,
        deep: variant.deep,
      }],
      variant.fallible,
      variant.node,
    );
    existing.add(key);
  }
}

function fallibleTypeKey(type: TypeExpr): TypeExpr {
  if (type.kind !== "TFn") return resultType(type);
  return { ...type, result: resultType(type.result) };
}

function resultType(type: TypeExpr): TypeExpr {
  if (
    type.kind === "TName" &&
    (type.name === "Result" || type.name === "Task") &&
    type.args.length === 2
  ) {
    return type;
  }
  return {
    kind: "TName",
    name: "Result",
    args: [type, { kind: "TName", name: "Js.Error", args: [] }],
  };
}

function unwrapFallibleType(type: TypeExpr): TypeExpr {
  if (
    type.kind === "TFn" &&
    type.result.kind === "TName" &&
    (type.result.name === "Result" || type.result.name === "Task") &&
    type.result.args.length === 2
  ) {
    return { ...type, result: type.result.args[0] };
  }
  return type;
}

function resolveTypeVarsFromArgs(
  type: TypeExpr,
  argTypes: (TypeExpr | undefined)[],
): TypeExpr {
  if (type.kind !== "TFn") return type;
  const subst = new Map<string, TypeExpr>();
  type.params.forEach((param, index) => collectTypeVarBindings(param, argTypes[index], subst));
  return subst.size ? substituteTypeVars(type, subst) : concretizeTypeVars(type);
}

function collectTypeVarBindings(
  expected: TypeExpr,
  actual: TypeExpr | undefined,
  subst: Map<string, TypeExpr>,
) {
  if (!actual) return;
  if (expected.kind === "TVar") {
    subst.set(expected.name, actual);
    return;
  }
  if (expected.kind === "TName" && actual.kind === "TName" && expected.name === actual.name) {
    expected.args.forEach((arg, index) => collectTypeVarBindings(arg, actual.args[index], subst));
    return;
  }
  if (expected.kind === "TTuple" && actual.kind === "TTuple") {
    expected.items.forEach((item, index) =>
      collectTypeVarBindings(item, actual.items[index], subst)
    );
    return;
  }
  if (expected.kind === "TFn" && actual.kind === "TFn") {
    expected.params.forEach((param, index) =>
      collectTypeVarBindings(param, actual.params[index], subst)
    );
    collectTypeVarBindings(expected.result, actual.result, subst);
  }
}

function substituteTypeVars(type: TypeExpr, subst: Map<string, TypeExpr>): TypeExpr {
  switch (type.kind) {
    case "TVar":
      return subst.get(type.name) ?? type;
    case "TName":
      return { ...type, args: type.args.map((arg) => substituteTypeVars(arg, subst)) };
    case "TTuple":
      return { ...type, items: type.items.map((item) => substituteTypeVars(item, subst)) };
    case "TFn":
      return {
        ...type,
        params: type.params.map((param) => substituteTypeVars(param, subst)),
        result: substituteTypeVars(type.result, subst),
      };
  }
}

function concretizeTypeVars(type: TypeExpr): TypeExpr {
  switch (type.kind) {
    case "TVar":
      return { kind: "TName", name: "Js.Value", args: [] };
    case "TName":
      return { ...type, args: type.args.map(concretizeTypeVars) };
    case "TTuple":
      return { ...type, items: type.items.map(concretizeTypeVars) };
    case "TFn":
      return {
        ...type,
        params: type.params.map(concretizeTypeVars),
        result: concretizeTypeVars(type.result),
      };
  }
}

// Resolve an array-like obligation (`Js.ArrayLike`, possibly inside `Option`) against the
// concrete call argument: the obligation leaf becomes the argument's concrete array-like type
// (e.g. `Uint8Array`), so a `Uint8Array` argument satisfies a buffer-source parameter. The
// surrounding structure is preserved, so `Option<Js.ArrayLike>` becomes `Option<Uint8Array>`
// and only `Some(uint8)` satisfies it — a bare `Uint8Array` does not slip past the Option.
// Arguments that do not supply a matching array-like leave the obligation in place, keeping
// the boundary type-safe by rejecting them.
export function resolveArrayLikeParams(
  type: TypeExpr,
  argTypes: (TypeExpr | undefined)[],
): TypeExpr {
  if (type.kind !== "TFn") return type;
  return {
    ...type,
    params: type.params.map((param, index) => resolveArrayLikeParam(param, argTypes[index])),
  };
}

function resolveArrayLikeParam(param: TypeExpr, arg: TypeExpr | undefined): TypeExpr {
  if (param.kind === "TName" && param.name === "Js.ArrayLike") {
    return arg && isArrayLikeArg(arg) ? arg : param;
  }
  if (param.kind === "TName" && param.name === "Option" && param.args.length === 1) {
    const inner = resolveArrayLikeParam(param.args[0], optionElement(arg));
    return inner === param.args[0] ? param : { ...param, args: [inner] };
  }
  return param;
}

// The obligation leaf inside an `Option` is resolved against the argument's `Option` element,
// so it only narrows when the argument is itself optional (`Some(arraylike)`).
function optionElement(arg: TypeExpr | undefined): TypeExpr | undefined {
  return arg?.kind === "TName" && arg.name === "Option" && arg.args.length === 1
    ? arg.args[0]
    : undefined;
}

function isArrayLikeArg(type: TypeExpr): boolean {
  return isArrayLikeTypeName(type);
}

export function solveReflectedFfiValue(
  original: Expr,
  variant: FfiVariant,
  result: InferResult,
): void {
  const inferred = inferredType(result, original);
  const value = resultValueType(inferred);
  if (!value) return;
  const placeholder = prune(value.type);
  if (!placeholder || placeholder.tag !== "ffi") return;
  const variantResult = callResultTypeExpr(variant.type);
  const reflected = value.wrapped ? unwrapResultTypeExpr(variantResult) : variantResult;
  if (!reflected) return;
  const materializedType = materializeReflectedType(reflected, result);
  if (!materializedType) return;
  try {
    solveReflectedFfiConstraints(
      placeholder,
      materializedType,
      original,
      reflected,
      value.wrapped && reflected !== variantResult,
    );
  } catch (error) {
    throwReflectedSolveDiagnostic(error, result);
  }
  resolveFfiFact(result.facts, placeholder.id, materializedType);
  recordExprFact(result.facts, original, {
    subject: "ffi-reflected",
    instantiated: inferred,
    origin: { source: "reflected-ffi", name: variant.internalName },
  });
}

function materializeReflectedType(
  reflected: TypeExpr,
  result: InferResult,
) {
  try {
    return typeFromAst(reflected, result.typeEnv, new Map(), {
      allowFreeVars: false,
      strEnv: result.structure.strEnv,
    });
  } catch {
    return undefined;
  }
}

function resultValueType(
  type: ReturnType<typeof inferredType>,
): { type: ReturnType<typeof prune>; wrapped: boolean } | undefined {
  const target = type ? prune(type) : undefined;
  if (target?.tag === "ffi") return { type: target, wrapped: false };
  if (target?.tag === "named" && target.name === "Result" && target.args.length === 2) {
    return { type: prune(target.args[0]), wrapped: true };
  }
  return undefined;
}

function callResultTypeExpr(type: TypeExpr | undefined): TypeExpr | undefined {
  return type?.kind === "TFn" ? type.result : type;
}

function unwrapResultTypeExpr(type: TypeExpr | undefined): TypeExpr | undefined {
  if (
    type?.kind === "TName" &&
    (type.name === "Result" || type.name === "Task") &&
    type.args.length === 2
  ) {
    return type.args[0];
  }
  return type;
}

function rememberVariantForeignTypeRefs(
  variants: {
    type: TypeExpr;
    receiverType?: TypeExpr;
    resultRef?: JsTypeRef;
    callbackParamRefs?: { params: JsTypeRef[] }[];
  }[],
  foreignTypeRefs: Map<string, JsTypeRef>,
) {
  for (const variant of variants) {
    // Nested identities first: walking a containing type (Js.Dict<Layer>) without a ref must
    // reuse them rather than guessing a global type of the same name.
    for (const ref of variant.resultRef?.nestedTypeRefs ?? []) {
      if (ref.type) rememberForeignTypeNames(ref.type, foreignTypeRefs, ref);
    }
    rememberForeignTypeNames(variant.type, foreignTypeRefs);
    if (variant.receiverType) rememberForeignTypeNames(variant.receiverType, foreignTypeRefs);
    if (variant.resultRef?.type) {
      rememberForeignTypeNames(variant.resultRef.type, foreignTypeRefs, variant.resultRef);
    }
    for (const callback of variant.callbackParamRefs ?? []) {
      for (const ref of callback.params) {
        if (ref.type) rememberForeignTypeNames(ref.type, foreignTypeRefs, ref);
      }
    }
  }
}

function rememberForeignTypeNames(
  type: TypeExpr,
  foreignTypeRefs: Map<string, JsTypeRef>,
  ref?: JsTypeRef,
) {
  switch (type.kind) {
    case "TName":
      if (isReflectedForeignTypeName(type.name)) {
        const known = foreignTypeRefs.get(type.name);
        // Reuse a nested identity registered under this name (Js.Dict<Layer>'s Layer); a
        // reflection-site ref such as an array element is not a type identity.
        const typeRef = ref ??
          (known && /^(?:global|module|nominal)-type:/.test(known.key) ? known : undefined) ??
          jsGlobalTypeRef(type.name);
        if (ref || !foreignTypeRefs.has(type.name)) foreignTypeRefs.set(type.name, typeRef);
        foreignTypeRefs.set(typeRef.key, typeRef);
        if (typeRef.generic) foreignTypeRefs.set(typeRef.generic.key, typeRef);
      }
      for (const arg of type.args) rememberForeignTypeNames(arg, foreignTypeRefs);
      break;
    case "TTuple":
      for (const item of type.items) rememberForeignTypeNames(item, foreignTypeRefs);
      break;
    case "TFn":
      for (const param of type.params) rememberForeignTypeNames(param, foreignTypeRefs);
      rememberForeignTypeNames(type.result, foreignTypeRefs);
      break;
    case "TVar":
      break;
  }
}

function isReflectedForeignTypeName(typeName: string): boolean {
  return /^[A-Za-z_$][\w$]*$/.test(typeName) &&
    !builtInTypeNames.has(typeName) &&
    !typeName.startsWith("Js.");
}

const builtInTypeNames = new Set([
  "Bool",
  "Real64.Real",
  "Option",
  "Result",
  "Task",
  "String",
  "Void",
]);

function resolveDelayedCallArg(
  arg: Expr,
  argIndex: number,
  variant: FfiVariant,
  ffi: FfiElaboration,
  result: InferResult,
  selected: Set<string>,
  options: ResolveOptions,
  valueRefs: Map<string, JsTypeRef>,
  resolveExpr: ResolveExpr,
): Expr {
  const callbackRefs = variant.callbackParamRefs?.find((item) => item.argIndex === argIndex);
  const localValueRefs = refsForCallbackArg(new Map(valueRefs), arg, callbackRefs?.params);
  const rewritten = rewriteExprCalls(
    arg,
    ffi.bindings,
    selected,
    localValueRefs,
    new Map(),
    ffi.foreignTypeRefs,
  );
  return resolveExpr(rewritten, ffi, result, selected, options, localValueRefs);
}
