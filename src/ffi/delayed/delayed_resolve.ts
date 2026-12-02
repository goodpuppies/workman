import { type Decl, type Expr, parseLongId, pathOf, type TypeExpr } from "../../ast.ts";
import { mapPatternExpressions } from "../../ast.ts";
import { receiverCallFallible } from "../receiver_safety.ts";
import { diagnosticError } from "../../diagnostic_model.ts";
import type { InferResult } from "../../infer.ts";
import { hostFfiDescendsInto } from "../../region_traversal.ts";
import { fresh, namedRecordFields, prune, show, solveFfi, type Ty } from "../../types.ts";
import { resolveFfiFact } from "../../infer/type_facts.ts";
import {
  contextualizeCallbackInputs,
  materializeBindingCall,
  materializeReceiverCall,
  materializeReceiverProperty,
  resolveArrayLikeParams,
} from "./materialize.ts";
import {
  expressionRefForReceiver,
  ffiCallPromiseElement,
  foreignReceiver,
  foreignTypeRefLookup,
  inferredType,
  isJsObjectTy,
  jsArrayMember,
  jsArrayReceiver,
  jsPromiseMember,
  jsPromiseReceiver,
  jsPromiseReceiverTypeExpr,
  knownTyToTypeExpr,
  promiseCallbackResultType,
  receiverTypeForRef,
  typeExprKey,
  withCallbackParamRefs,
} from "./receiver_models.ts";
import type { ResolveOptions } from "./types.ts";
import {
  callArgHint,
  callHintKey,
  dynamicReceiverArgType,
  type FfiElaboration,
  fn,
  isDecl,
  name,
} from "../shared.ts";
import {
  type JsCallArgHint,
  jsRefCall,
  jsRefCallMember,
  jsRefDeepCall,
  jsRefHasMemberPath,
  jsRefMember,
  jsRefMemberTypeText,
  jsRefMissingMember,
  jsRefTypeExpr,
  jsTypeExprValueRef,
  type JsTypeRef,
} from "../reflect/types.ts";
import { typeExprKey as reflectTypeExprKey } from "../reflect/ts_type_expr.ts";
import {
  callArgHintForReflection,
  contextualFfiCallArgHints,
  jsTypedArrayMember,
  receiverTypeThroughObligations,
} from "./delayed_reflection_hints.ts";
import {
  addVariants,
  type FfiBinding,
  type FfiVariant,
  memberVariants,
  selectVariant,
} from "../shared.ts";

export function resolveDelayedDecl(
  decl: Decl,
  ffi: FfiElaboration,
  result: InferResult,
  selected: Set<string>,
  options: ResolveOptions,
  valueRefs: Map<string, JsTypeRef>,
): Decl {
  if (decl.kind !== "LetDecl") return decl;
  return {
    ...decl,
    bindings: decl.bindings.map((binding) => ({
      ...binding,
      value: resolveDelayedExpr(binding.value, ffi, result, selected, options, valueRefs),
    })),
  };
}

function resolveDelayedExpr(
  expr: Expr,
  ffi: FfiElaboration,
  result: InferResult,
  selected: Set<string>,
  options: ResolveOptions,
  valueRefs: Map<string, JsTypeRef>,
): Expr {
  switch (expr.kind) {
    case "FfiGet":
      return resolveDelayedFfiGet(expr, ffi, result, selected, options, valueRefs);
    case "FfiCall":
      return resolveDelayedFfiCall(expr, ffi, result, selected, options, valueRefs);
    case "FfiBindingCall":
      return resolveDelayedFfiBindingCall(expr, ffi, result, selected, options, valueRefs);
    case "Call":
      const acquiredCallee = inferredType(result, expr.callee);
      const acquiredType = acquiredCallee
        ? receiverTypeThroughObligations(acquiredCallee)
        : undefined;
      const acquired = acquiredType
        ? foreignReceiver(
          acquiredType,
          foreignTypeRefLookup(ffi.foreignTypeRefs, options.foreignTypeRefs),
        )
        : undefined;
      if (acquired?.ref.key.startsWith("callable:")) {
        if (acquired.type.kind === "TName") {
          ffi.foreignTypeRefs.set(acquired.type.name, acquired.ref);
        }
        ffi.foreignTypeRefs.set(acquired.ref.key, acquired.ref);
        const hints = () =>
          expr.args.map((arg) => {
            const literal = callArgHint(arg);
            if (literal.kind === "number" || literal.kind === "string") return literal;
            const argumentType = inferredType(result, arg);
            const foreign = argumentType
              ? foreignReceiver(
                argumentType,
                foreignTypeRefLookup(ffi.foreignTypeRefs, options.foreignTypeRefs),
              )
              : undefined;
            if (foreign) return { kind: "ref" as const, ref: foreign.ref, type: foreign.type };
            const hint = callArgHintForReflection(arg, result);
            return hint.kind === "function" ? { ...hint, paramTypes: undefined } : hint;
          });
        const initialHints = hints();
        if (initialHints.some((hint) => hint.kind === "unknown")) {
          throw diagnosticError(
            new Error(
              "cannot determine the TypeScript argument type for an acquired JavaScript callable",
            ),
            expr.node,
            "ffi.callable-argument-type",
          );
        }
        const seed = jsRefCall(acquired.ref, initialHints);
        contextualizeCallbackInputs(expr.args, seed?.variants?.[0].callbackParamRefs, result);
        const member = jsRefCall(acquired.ref, hints());
        if (!member) {
          throw diagnosticError(
            new Error(
              "cannot resolve acquired JavaScript callable: TypeScript rejected the supplied arguments or the selected result has no Workman representation",
            ),
            expr.node,
            "ffi.unsupported-callable-call",
          );
        }
        const original = {
          kind: "FfiCall" as const,
          receiver: expr.callee,
          path: [],
          args: expr.args,
          node: expr.node,
        };
        result.types.set(original, inferredType(result, expr)!);
        return materializeReceiverCall(
          original,
          expr.callee,
          [],
          expr.args,
          acquired.type,
          member,
          `__callable.${acquired.ref.key}(${callHintKey(expr.args)})`,
          ffi,
          result,
          selected,
          options,
          valueRefs,
          resolveDelayedExpr,
          acquired.ref.callableFallible ?? true,
        );
      }
      if (expr.callee.kind === "Var") {
        rejectLegacyDeepDottedCall(expr, ffi, result);
        const deep = resolveDeepReflectedCall(expr, ffi, result, selected, valueRefs);
        if (deep) return deep;
        const directArrayLike = resolveDirectArrayLikeCall(
          expr,
          ffi,
          result,
          selected,
          options,
          valueRefs,
        );
        if (directArrayLike) return directArrayLike;
      }
      // Resolve arguments before the callee. A nested reflected call can solve the type
      // variable that selects a first-class reflected function in the callee, as in:
      // `via Result console.log(via Result chalk.magenta(value))`.
      const args = expr.args.map((arg) =>
        resolveDelayedExpr(arg, ffi, result, selected, options, valueRefs)
      );
      return {
        ...expr,
        callee: resolveDelayedExpr(expr.callee, ffi, result, selected, options, valueRefs),
        args,
      };
    case "Tuple":
      return {
        ...expr,
        items: expr.items.map((item) =>
          resolveDelayedExpr(item, ffi, result, selected, options, valueRefs)
        ),
      };
    case "Record":
      return {
        ...expr,
        fields: expr.fields.map((field) => ({
          ...field,
          value: resolveDelayedExpr(field.value, ffi, result, selected, options, valueRefs),
        })),
      };
    case "JsonObject":
      return {
        ...expr,
        fields: expr.fields.map((field) => ({
          ...field,
          value: resolveDelayedExpr(field.value, ffi, result, selected, options, valueRefs),
        })),
      };
    case "JsonArray":
      return {
        ...expr,
        items: expr.items.map((item) =>
          resolveDelayedExpr(item, ffi, result, selected, options, valueRefs)
        ),
      };
    case "Lambda":
      if (!hostFfiDescendsInto(expr)) return expr;
      return {
        ...expr,
        body: resolveDelayedExpr(expr.body, ffi, result, selected, options, new Map(valueRefs)),
      };
    case "If":
      return {
        ...expr,
        cond: resolveDelayedExpr(expr.cond, ffi, result, selected, options, valueRefs),
        thenExpr: resolveDelayedExpr(expr.thenExpr, ffi, result, selected, options, valueRefs),
        elseExpr: resolveDelayedExpr(expr.elseExpr, ffi, result, selected, options, valueRefs),
      };
    case "Match":
      return {
        ...expr,
        value: resolveDelayedExpr(expr.value, ffi, result, selected, options, valueRefs),
        arms: expr.arms.map((arm) => ({
          ...arm,
          pattern: mapPatternExpressions(
            arm.pattern,
            (value) => resolveDelayedExpr(value, ffi, result, selected, options, valueRefs),
          ),
          body: resolveDelayedExpr(arm.body, ffi, result, selected, options, new Map(valueRefs)),
        })),
      };
    case "Panic":
      return {
        ...expr,
        message: resolveDelayedExpr(expr.message, ffi, result, selected, options, valueRefs),
      };
    case "Block": {
      const localValueRefs = new Map(valueRefs);
      const items = expr.items.map((item) => {
        const resolved = isDecl(item)
          ? resolveDelayedDecl(item, ffi, result, selected, options, localValueRefs)
          : resolveDelayedExpr(item, ffi, result, selected, options, localValueRefs);
        return resolved;
      });
      return {
        ...expr,
        items,
        result: resolveDelayedExpr(expr.result, ffi, result, selected, options, localValueRefs),
      };
    }
    case "Ascribed":
      return {
        ...expr,
        value: resolveDelayedExpr(expr.value, ffi, result, selected, options, valueRefs),
      };
    case "Binary":
      return {
        ...expr,
        left: resolveDelayedExpr(expr.left, ffi, result, selected, options, valueRefs),
        right: resolveDelayedExpr(expr.right, ffi, result, selected, options, valueRefs),
      };
    case "Unary":
      return {
        ...expr,
        value: resolveDelayedExpr(expr.value, ffi, result, selected, options, valueRefs),
      };
    case "Pipe":
      const pipeCallee = inferredType(result, expr.right);
      const pipeTarget = pipeCallee ? prune(pipeCallee) : undefined;
      if (pipeTarget?.tag === "named" && pipeTarget.foreignKey?.startsWith("callable:")) {
        const invocation = {
          kind: "Call" as const,
          callee: expr.right,
          args: [expr.left],
          node: expr.node,
        };
        result.types.set(invocation, inferredType(result, expr)!);
        return resolveDelayedExpr(invocation, ffi, result, selected, options, valueRefs);
      }
      return {
        ...expr,
        left: resolveDelayedExpr(expr.left, ffi, result, selected, options, valueRefs),
        right: resolveDelayedExpr(expr.right, ffi, result, selected, options, valueRefs),
      };
    default:
      return expr;
  }
}

function rejectLegacyDeepDottedCall(
  expr: Extract<Expr, { kind: "Call" }>,
  ffi: FfiElaboration,
  result: InferResult,
): void {
  if (expr.callee.kind !== "Var") return;
  // A nominal record function can share its label with a reflected member.
  // Inference has already selected the record owner, so this is an ordinary
  // Workman projection rather than legacy JavaScript dotted syntax.
  if (
    result.facts.recordProjections.has(expr.callee) ||
    result.facts.recordProjectionRequirements.has(expr.callee)
  ) return;
  const path = pathOf(expr.callee);
  const root = path.qualifiers[0];
  if (!root || !/^[a-z_]/.test(root)) return;
  const memberPath = [...path.qualifiers.slice(1), path.id];
  const match = uniqueDeepRecordMember(ffi, memberPath);
  if (!match || match.member.kind !== "TFn") return;
  const receiver = path.qualifiers.join(".");
  throw diagnosticError(
    new Error(
      `legacy dotted JavaScript method access ${receiver}.${path.id} is no longer supported; use ${receiver} :> .${path.id}`,
    ),
    expr.callee.node,
    "ffi.local-member-pipe-required",
  );
}

function rememberGenericReceiver(
  foreign: { ref: JsTypeRef; type: TypeExpr },
  ffi: FfiElaboration,
) {
  if (foreign.type.kind !== "TName") return;
  ffi.foreignTypeRefs.set(foreign.type.name, foreign.ref);
  ffi.foreignTypeRefs.set(foreign.ref.key, foreign.ref);
  if (foreign.ref.generic) ffi.foreignTypeRefs.set(foreign.ref.generic.key, foreign.ref);
}

function resolveDelayedFfiBindingCall(
  expr: Extract<Expr, { kind: "FfiBindingCall" }>,
  ffi: FfiElaboration,
  result: InferResult,
  selected: Set<string>,
  options: ResolveOptions,
  valueRefs: Map<string, JsTypeRef>,
): Expr {
  return materializeBindingCall(
    expr,
    expr.args.map((arg) =>
      arg.kind === "Lambda"
        ? arg
        : resolveDelayedExpr(arg, ffi, result, selected, options, valueRefs)
    ),
    ffi,
    result,
    selected,
    options,
    valueRefs,
    resolveDelayedExpr,
  );
}

function resolveDelayedFfiGet(
  expr: Extract<Expr, { kind: "FfiGet" }>,
  ffi: FfiElaboration,
  result: InferResult,
  selected: Set<string>,
  options: ResolveOptions,
  valueRefs: Map<string, JsTypeRef>,
): Expr {
  // Resolve the receiver first: materializing a nested receiver call can solve its FFI
  // placeholder in place, which may reveal a concrete receiver type for this access.
  const receiver = resolveDelayedExpr(expr.receiver, ffi, result, selected, options, valueRefs);
  const receiverType = receiverTypeThroughObligations(inferredType(result, expr.receiver));
  const foreignTypeRefs = foreignTypeRefLookup(ffi.foreignTypeRefs, options.foreignTypeRefs);
  const foreign = receiverType ? foreignReceiver(receiverType, foreignTypeRefs) : undefined;
  if (foreign) {
    rememberGenericReceiver(foreign, ffi);
    const member = jsRefMember(foreign.ref, expr.path);
    if (member) {
      return materializeReceiverProperty(
        expr,
        receiver,
        expr.path,
        foreign.type,
        member,
        `__receiver.${receiverCallFallible(foreign.ref) ? "" : "unsafe."}${foreign.ref.key}.${
          expr.path.join(".")
        }`,
        ffi.bindings,
        ffi.foreignTypeRefs,
        result,
        selected,
        receiverCallFallible(foreign.ref),
      );
    }
    rejectMissingJsMember(foreign.ref, expr);
    throw diagnosticError(
      new Error(`cannot resolve JS FFI property ${expr.path.join(".")} on ${foreign.ref.key}`),
      expr.node,
    );
  }
  const array = jsArrayReceiver(receiverType);
  const arrayRef = array
    ? jsTypeExprValueRef(`array:${reflectTypeExprKey(array.type)}`, array.type)
    : undefined;
  const arrayMember = arrayRef ? jsRefMember(arrayRef, expr.path) : undefined;
  if (array && arrayMember) {
    return materializeReceiverProperty(
      expr,
      receiver,
      expr.path,
      array.type,
      arrayMember,
      `__dynamic_array.${typeExprKey(array.type)}.${expr.path.join(".")}`,
      ffi.bindings,
      ffi.foreignTypeRefs,
      result,
      selected,
    );
  }
  if (arrayRef) rejectMissingJsMember(arrayRef, expr);
  const expressionRef = expressionRefForReceiver(expr.receiver, receiver, ffi, valueRefs);
  if (expressionRef) {
    const member = jsRefMember(expressionRef, expr.path);
    if (member) {
      return materializeReceiverProperty(
        expr,
        receiver,
        expr.path,
        receiverTypeForRef(expressionRef),
        member,
        `__receiver.${expressionRef.key}.${expr.path.join(".")}`,
        ffi.bindings,
        ffi.foreignTypeRefs,
        result,
        selected,
      );
    }
    rejectMissingJsMember(expressionRef, expr);
  }
  if (
    receiverType && isJsObjectTy(receiverType) && expr.path.length === 1 && expr.path[0] === "at"
  ) {
    throw diagnosticError(
      new Error(
        "cannot use typed array method at on opaque Js.Object; assert a Js.Array<T> shape first",
      ),
      expr.node,
    );
  }
  if (!receiverType || prune(receiverType).tag === "var") {
    const deepRecordProperty = deepRecordReceiverProperty(
      expr,
      receiver,
      ffi,
      result,
      selected,
    );
    if (deepRecordProperty) return deepRecordProperty;
    return { ...expr, receiver };
  }
  const recordProperty = resolvedRecordProperty(expr, receiver, receiverType, result);
  if (recordProperty) return recordProperty;
  rejectMissingRecordField(receiverType, expr.path, expr.node);
  if (options.dynamicFallback === false) {
    return { ...expr, receiver };
  }
  // Tuples, primitives and functions are Workman values, never JS objects, so a dotted name on
  // one is a missing field rather than a JS lookup that failed.
  const plain = prune(receiverType);
  if (plain.tag === "tuple" || plain.tag === "prim" || plain.tag === "fn") {
    throw diagnosticError(
      new Error(`type ${show(receiverType)} has no field ${expr.path[0]}`),
      expr.node,
    );
  }
  if (!isJsObjectTy(receiverType)) {
    throw diagnosticError(
      new Error(
        `cannot resolve JS FFI property ${expr.path.join(".")} for receiver type ${
          receiverType ? show(receiverType) : "unknown"
        }`,
      ),
      expr.node,
    );
  }
  return materializeReceiverProperty(
    expr,
    receiver,
    expr.path,
    name("Js.Object"),
    { name: expr.path.at(-1)!, type: name("Js.Value") },
    `__dynamic.${expr.path.join(".")}`,
    ffi.bindings,
    ffi.foreignTypeRefs,
    result,
    selected,
  );
}

function resolvedRecordProperty(
  expr: Extract<Expr, { kind: "FfiGet" }>,
  receiver: Expr,
  receiverType: Ty,
  result: InferResult,
): Expr | undefined {
  if (receiver.kind !== "Var") return undefined;
  const target = prune(receiverType);
  if (target.tag !== "struct" && (target.tag !== "named" || !target.recordFields)) {
    return undefined;
  }
  const member = recordPathMemberTy(target, expr.path);
  if (!member) return undefined;
  const inferred = inferredType(result, expr);
  const placeholder = inferred ? prune(inferred) : undefined;
  if (placeholder?.tag === "ffi") {
    solveFfi(placeholder, member);
    resolveFfiFact(result.facts, placeholder.id, member, { source: "synthetic" });
  }
  const name = `${receiver.name}.${expr.path.join(".")}`;
  return { kind: "Var", name, path: parseLongId(name), node: expr.node };
}

function rejectMissingRecordField(
  receiverType: Ty,
  path: string[],
  node: Expr["node"],
): void {
  const target = prune(receiverType);
  if (target.tag !== "named" || !target.recordFields || path.length === 0) return;
  const requested = path[0];
  if (target.recordFields.some((field) => field.name === requested)) return;
  const available = target.recordFields.map((field) => field.name).join(", ") || "(none)";
  throw diagnosticError(
    new Error(
      `record ${target.name} has no field ${requested}; available fields: ${available}`,
    ),
    node,
    "record.unknown-field",
  );
}

function rejectMissingJsMember(
  ref: JsTypeRef,
  expr: Extract<Expr, { kind: "FfiCall" | "FfiGet" }>,
): void {
  const missing = jsRefMissingMember(ref, expr.path);
  if (!missing) return;
  const reflected = jsRefTypeExpr(ref);
  const receiver = missing.receiver.startsWith("__wm_") && reflected
    ? typeExprKey(reflected).replace(/:(?:safe|unsafe)\b/g, "")
    : missing.receiver;
  throw diagnosticError(
    new Error(`JavaScript type ${receiver} has no member ${missing.member}`),
    expr.node,
    "ffi.unknown-member",
  );
}

function resolveDelayedFfiCall(
  expr: Extract<Expr, { kind: "FfiCall" }>,
  ffi: FfiElaboration,
  result: InferResult,
  selected: Set<string>,
  options: ResolveOptions,
  valueRefs: Map<string, JsTypeRef>,
): Expr {
  // Resolve the receiver first: materializing a nested receiver call can solve its FFI
  // placeholder in place, which may reveal a concrete receiver type for this access.
  const receiver = resolveDelayedExpr(expr.receiver, ffi, result, selected, options, valueRefs);
  const receiverType = receiverTypeThroughObligations(inferredType(result, expr.receiver));
  const foreignTypeRefs = foreignTypeRefLookup(ffi.foreignTypeRefs, options.foreignTypeRefs);
  const foreign = receiverType ? foreignReceiver(receiverType, foreignTypeRefs) : undefined;
  if (foreign) {
    rememberGenericReceiver(foreign, ffi);
    const callMember = reflectedFfiCallMember(foreign.ref, expr, result);
    const member = callMember ?? jsRefMember(foreign.ref, expr.path);
    if (member) {
      return materializeReceiverCall(
        expr,
        receiver,
        expr.path,
        expr.args,
        foreign.type,
        member,
        `__receiver.${receiverCallFallible(foreign.ref) ? "" : "unsafe."}${foreign.ref.key}.${
          expr.path.join(".")
        }${callMember ? `(${callHintKey(expr.args)})` : ""}`,
        ffi,
        result,
        selected,
        options,
        valueRefs,
        resolveDelayedExpr,
        receiverCallFallible(foreign.ref),
      );
    }
    const memberExists = jsRefHasMemberPath(foreign.ref, expr.path);
    if (!memberExists) rejectMissingJsMember(foreign.ref, expr);
    const reflectedType = memberExists ? jsRefMemberTypeText(foreign.ref, expr.path) : undefined;
    throw diagnosticError(
      new Error(
        memberExists
          ? `JS member ${
            expr.path.join(".")
          } exists on ${foreign.ref.key}, but Workman cannot represent its reflected TypeScript call signature${
            reflectedType ? ` ${reflectedType}` : ""
          }; this is an unsupported FFI type shape rather than a missing JavaScript member`
          : `cannot resolve JS FFI method ${
            expr.path.join(".")
          } on ${foreign.ref.key}; the JavaScript member does not exist`,
      ),
      expr.node,
      memberExists ? "ffi.unsupported-reflected-member" : "ffi.unknown-member",
    );
  }
  const array = jsArrayReceiver(receiverType);
  const arrayRef = array
    ? jsTypeExprValueRef(`array:${reflectTypeExprKey(array.type)}`, array.type)
    : undefined;
  const arrayMember = array
    ? jsTypedArrayMember(array, expr, result) ??
      (arrayRef ? reflectedFfiCallMember(arrayRef, expr, result) : undefined)
    : undefined;
  if (array && arrayMember) {
    return materializeReceiverCall(
      expr,
      receiver,
      expr.path,
      expr.args,
      array.type,
      arrayMember,
      `__dynamic_array.${typeExprKey(array.type)}.${expr.path.join(".")}`,
      ffi,
      result,
      selected,
      options,
      valueRefs,
      resolveDelayedExpr,
    );
  }
  if (arrayRef) rejectMissingJsMember(arrayRef, expr);
  if (
    receiverType && isJsObjectTy(receiverType) && expr.path.length === 1 && expr.path[0] === "at"
  ) {
    throw diagnosticError(
      new Error(
        "cannot use typed array method at on opaque Js.Object; assert a Js.Array<T> shape first",
      ),
      expr.node,
    );
  }
  const expressionRef = expressionRefForReceiver(expr.receiver, receiver, ffi, valueRefs);
  // A reflected receiver ref carries richer member info (callback param refs) than the
  // synthetic promise ref, so prefer it even when the receiver type is already known.
  const expressionPromiseRef = expressionRef
    ? jsPromiseReceiverTypeExpr(jsRefTypeExpr(expressionRef))
    : undefined;
  const promise = expressionPromiseRef ? undefined : jsPromiseReceiver(receiverType);
  const promiseSyntheticRef = promise
    ? jsTypeExprValueRef(`promise:${reflectTypeExprKey(promise.type)}`, promise.type)
    : undefined;
  const promiseReflectedMember = promiseSyntheticRef
    ? reflectedFfiCallMember(promiseSyntheticRef, expr, result)
    : undefined;
  // Prefer the local promise model: it keeps Workman-side element types (records, Js.Dict)
  // that cannot round-trip through TS reflection. Callback param refs still come from the
  // reflected member so callback bodies rewrite against reflected receivers.
  const promiseMember = promise
    ? withCallbackParamRefs(
      jsPromiseMember(
        promise,
        expr.path,
        promiseCallbackResultType(expr.args[0], result),
        ffiCallPromiseElement(inferredType(result, expr)),
      ),
      promiseReflectedMember,
    ) ?? promiseReflectedMember
    : undefined;
  if (promise && promiseMember) {
    return materializeReceiverCall(
      expr,
      receiver,
      expr.path,
      expr.args,
      promise.type,
      promiseMember,
      `__dynamic_promise.${typeExprKey(promise.type)}.${expr.path.join(".")}`,
      ffi,
      result,
      selected,
      options,
      valueRefs,
      resolveDelayedExpr,
    );
  }
  if (expressionRef) {
    const promiseRef = jsPromiseReceiverTypeExpr(jsRefTypeExpr(expressionRef));
    const promiseRefMember = promiseRef
      ? reflectedFfiCallMember(expressionRef, expr, result)
      : undefined;
    if (promiseRef && promiseRefMember) {
      return materializeReceiverCall(
        expr,
        receiver,
        expr.path,
        expr.args,
        promiseRef.type,
        promiseRefMember,
        `__dynamic_promise.${typeExprKey(promiseRef.type)}.${expr.path.join(".")}`,
        ffi,
        result,
        selected,
        options,
        valueRefs,
        resolveDelayedExpr,
      );
    }
    const callMember = reflectedFfiCallMember(expressionRef, expr, result);
    const member = callMember ?? jsRefMember(expressionRef, expr.path);
    if (member) {
      return materializeReceiverCall(
        expr,
        receiver,
        expr.path,
        expr.args,
        receiverTypeForRef(expressionRef),
        member,
        `__receiver.${expressionRef.key}.${expr.path.join(".")}${
          callMember ? `(${callHintKey(expr.args)})` : ""
        }`,
        ffi,
        result,
        selected,
        options,
        valueRefs,
        resolveDelayedExpr,
      );
    }
    rejectMissingJsMember(expressionRef, expr);
  }
  if (!receiverType || prune(receiverType).tag === "var") {
    const deepRecordCall = deepRecordReceiverCall(
      expr,
      receiver,
      ffi,
      result,
      selected,
      options,
      valueRefs,
    );
    if (deepRecordCall) return deepRecordCall;
    return {
      ...expr,
      receiver,
      args: expr.args.map((arg) =>
        resolveDelayedExpr(arg, ffi, result, selected, options, valueRefs)
      ),
    };
  }
  const recordCall = recordReceiverCall(
    expr,
    receiver,
    receiverType,
    ffi,
    result,
    selected,
    options,
    valueRefs,
  );
  if (recordCall) return recordCall;
  if (options.dynamicFallback === false) {
    return {
      ...expr,
      receiver,
      args: expr.args.map((arg) =>
        resolveDelayedExpr(arg, ffi, result, selected, options, valueRefs)
      ),
    };
  }
  if (!isJsObjectTy(receiverType)) {
    throw diagnosticError(
      new Error(
        `cannot resolve JS FFI method ${expr.path.join(".")} for receiver type ${
          receiverType ? show(receiverType) : "unknown"
        }`,
      ),
      expr.node,
    );
  }
  return materializeReceiverCall(
    expr,
    receiver,
    expr.path,
    expr.args,
    name("Js.Object"),
    {
      name: expr.path.at(-1)!,
      type: fn(
        expr.args.map(dynamicReceiverArgType),
        dynamicCallResultType(inferredType(result, expr)),
      ),
    },
    `__dynamic.${expr.path.join(".")}`,
    ffi,
    result,
    selected,
    options,
    valueRefs,
    resolveDelayedExpr,
  );
}

function reflectedFfiCallMember(
  ref: JsTypeRef,
  expr: Extract<Expr, { kind: "FfiCall" }>,
  result: InferResult,
) {
  const supplied = expr.args.map((arg) => callArgHintForReflection(arg, result));
  const missing = contextualFfiCallArgHints(expr, result);
  if (missing.length > 0) {
    const declared = jsRefMember(ref, expr.path);
    const totalArity = supplied.length + missing.length;
    if (declared) {
      const arities = [
        ...new Set(
          memberVariants(declared).flatMap((variant) =>
            variant.type.kind === "TFn" ? [variant.type.params.length] : []
          ),
        ),
      ].sort((left, right) => left - right);
      if (!arities.includes(totalArity)) {
        throw diagnosticError(
          new Error(
            `cannot partially apply JS FFI method ${
              expr.path.join(".")
            }: HM requires ${missing.length} remaining arguments after ${supplied.length} supplied; available total arities: ${
              arities.join(", ")
            }`,
          ),
          expr.node,
        );
      }
      const partial = jsRefCallMember(ref, expr.path, [...supplied, ...missing]);
      if (!partial) {
        throw diagnosticError(
          new Error(
            `cannot determine a monomorphic JS FFI overload for partial ${expr.path.join(".")}`,
          ),
          expr.node,
        );
      }
      return partial;
    }
  }
  return jsRefCallMember(ref, expr.path, supplied);
}

function dynamicCallResultType(type: Ty | undefined): TypeExpr {
  const target = type ? prune(type) : undefined;
  if (target?.tag === "ffi") {
    for (const constraint of target.constraints ?? []) {
      const constrained = unwrapCarrierTypeExpr(knownTyToTypeExpr(constraint));
      if (constrained && !containsTypeVariable(constrained)) return constrained;
    }
  }
  const known = target ? knownTyToTypeExpr(target) : undefined;
  const candidate = unwrapCarrierTypeExpr(known) ?? known;
  return candidate && !containsTypeVariable(candidate) ? candidate : name("Js.Value");
}

function recordReceiverCall(
  expr: Extract<Expr, { kind: "FfiCall" }>,
  receiver: Expr,
  receiverType: Ty | undefined,
  ffi: FfiElaboration,
  result: InferResult,
  selected: Set<string>,
  options: ResolveOptions,
  valueRefs: Map<string, JsTypeRef>,
): Expr | undefined {
  if (receiver.kind !== "Var" || !receiverType) return undefined;
  const target = prune(receiverType);
  if (target.tag !== "named" || !target.recordFields) return undefined;
  const member = recordPathMember(target, expr.path);
  if (!member || member.kind !== "TFn") return undefined;
  const receiverTypeExpr = knownTyToTypeExpr(target);
  if (!receiverTypeExpr) return undefined;
  return materializeReceiverCall(
    expr,
    receiver,
    expr.path,
    expr.args,
    receiverTypeExpr,
    { name: expr.path.at(-1)!, type: flattenTupledParams(member) },
    `__deep_record.${typeExprKey(receiverTypeExpr)}.${expr.path.join(".")}`,
    ffi,
    result,
    selected,
    options,
    valueRefs,
    resolveDelayedExpr,
  );
}

function deepRecordReceiverProperty(
  expr: Extract<Expr, { kind: "FfiGet" }>,
  receiver: Expr,
  ffi: FfiElaboration,
  result: InferResult,
  selected: Set<string>,
): Expr | undefined {
  const match = uniqueDeepRecordMember(ffi, expr.path);
  if (!match) return undefined;
  return materializeReceiverProperty(
    expr,
    receiver,
    expr.path,
    match.receiverType,
    { name: expr.path.at(-1)!, type: match.member },
    `__deep_record.${typeExprKey(match.receiverType)}.${expr.path.join(".")}`,
    ffi.bindings,
    ffi.foreignTypeRefs,
    result,
    selected,
  );
}

function deepRecordReceiverCall(
  expr: Extract<Expr, { kind: "FfiCall" }>,
  receiver: Expr,
  ffi: FfiElaboration,
  result: InferResult,
  selected: Set<string>,
  options: ResolveOptions,
  valueRefs: Map<string, JsTypeRef>,
): Expr | undefined {
  const match = uniqueDeepRecordMember(ffi, expr.path);
  if (!match || match.member.kind !== "TFn") return undefined;
  return materializeReceiverCall(
    expr,
    receiver,
    expr.path,
    expr.args,
    match.receiverType,
    { name: expr.path.at(-1)!, type: flattenTupledParams(match.member) },
    `__deep_record.${typeExprKey(match.receiverType)}.${expr.path.join(".")}`,
    ffi,
    result,
    selected,
    options,
    valueRefs,
    resolveDelayedExpr,
  );
}

function uniqueDeepRecordMember(
  ffi: FfiElaboration,
  path: string[],
): { receiverType: TypeExpr; member: TypeExpr } | undefined {
  const matches: { receiverType: TypeExpr; member: TypeExpr }[] = [];
  for (const record of ffi.deepRecords?.values() ?? []) {
    const member = recordTypeExprPathMember(ffi, record, path);
    if (!member) continue;
    matches.push({
      receiverType: { kind: "TName", name: record.name, args: [] },
      member,
    });
  }
  return matches.length === 1 ? matches[0] : undefined;
}

function recordTypeExprPathMember(
  ffi: FfiElaboration,
  record: Extract<Decl, { kind: "RecordDecl" }>,
  path: string[],
): TypeExpr | undefined {
  let currentRecord: Extract<Decl, { kind: "RecordDecl" }> | undefined = record;
  let current: TypeExpr | undefined;
  for (const [index, part] of path.entries()) {
    if (!currentRecord) return undefined;
    current = currentRecord.fields.find((field) => field.name === part)?.type;
    if (!current) return undefined;
    if (index === path.length - 1) return current;
    currentRecord = current.kind === "TName" ? ffi.deepRecords?.get(current.name) : undefined;
  }
  return current;
}

// Workman represents a multi-argument function as a single tuple parameter
// (`(a, b) => r` is `fn([(a, b)], r)`), whereas the FFI receiver pipeline
// (`prependReceiver`/`selectVariant`) works with flat positional parameters like the
// reflected-receiver path produces. Flatten a lone tuple parameter so a deep-record method
// matches its call's argument arity.
function flattenTupledParams(type: TypeExpr): TypeExpr {
  if (
    type.kind === "TFn" && type.params.length === 1 && type.params[0].kind === "TTuple"
  ) {
    return { ...type, params: type.params[0].items };
  }
  return type;
}

function recordPathMember(
  type: Extract<Ty, { tag: "named" }>,
  path: string[],
): TypeExpr | undefined {
  let current: Ty = type;
  for (const part of path) {
    const target = prune(current);
    if (target.tag !== "named" || !target.recordFields) return undefined;
    const found = namedRecordFields(target)?.find((field) => field.name === part);
    if (!found) return undefined;
    current = found.type;
  }
  return knownTyToTypeExpr(current);
}

function recordPathMemberTy(
  type: Ty,
  path: string[],
): Ty | undefined {
  let current: Ty = type;
  for (const part of path) {
    const target = prune(current);
    const fields = target.tag === "struct"
      ? target.fields
      : target.tag === "named"
      ? namedRecordFields(target)
      : undefined;
    if (!fields) return undefined;
    let found = fields.find((field) => field.name === part);
    if (!found && target.tag === "struct") {
      found = { name: part, type: fresh() };
      target.fields.push(found);
    }
    if (!found) return undefined;
    current = found.type;
  }
  return current;
}

function unwrapCarrierTypeExpr(type: TypeExpr | undefined): TypeExpr | undefined {
  if (
    type?.kind === "TName" &&
    (type.name === "Result" || type.name === "Task") &&
    type.args.length === 2
  ) {
    return type.args[0];
  }
  return undefined;
}

function containsTypeVariable(type: TypeExpr): boolean {
  switch (type.kind) {
    case "TVar":
      return true;
    case "TName":
      return type.args.some(containsTypeVariable);
    case "TTuple":
      return type.items.some(containsTypeVariable);
    case "TFn":
      return type.params.some(containsTypeVariable) || containsTypeVariable(type.result);
  }
}

function resolveDeepReflectedCall(
  expr: Extract<Expr, { kind: "Call" }>,
  ffi: FfiElaboration,
  _result: InferResult,
  selected: Set<string>,
  _valueRefs: Map<string, JsTypeRef>,
): Expr | undefined {
  if (expr.callee.kind !== "Var") return undefined;
  const binding = ffi.bindings.get(expr.callee.name);
  const directVariants = binding?.variants.filter((variant) => variant.deep && variant.callRef) ??
    [];
  const found = directVariants.length === 0
    ? findVariantByInternalName(ffi.bindings, expr.callee.name)
    : undefined;
  const variants = directVariants.length > 0
    ? directVariants
    : found?.variant.deep && found.variant.callRef
    ? [found.variant]
    : [];
  if (variants.length === 0) return undefined;
  const original = variants.find((variant) => typeCallArity(variant.type) === expr.args.length);
  if (!original?.callRef) return undefined;
  const reflected = jsRefDeepCall(original.callRef, expr.args);
  if (!reflected) return undefined;
  ffi.deepRecords ??= new Map();
  for (const record of reflected.records) ffi.deepRecords.set(record.name, record);
  const surfaceName = found?.surfaceName ?? expr.callee.name;
  addVariants(
    ffi.bindings,
    surfaceName,
    original.memberName,
    original.target,
    [{
      type: replaceCallResult(
        original.fallible ? unwrapFallibleType(original.type) : original.type,
        reflected.type,
      ),
      receiverType: original.receiverType,
      callRef: original.callRef,
      deep: true,
    }],
    original.fallible,
    original.node,
  );
  const specialized = lastVariant(ffi.bindings.get(surfaceName)?.variants ?? []);
  if (!specialized) return undefined;
  selected.add(specialized.internalName);
  return {
    ...expr,
    callee: { kind: "Var", name: specialized.internalName },
  };
}

// Direct FFI binding calls (global/namespace members, constructors) pick their variant at
// elaboration time, before argument types exist, so an array-like obligation in that variant's
// signature is never narrowed there. In the delayed pass the inferred argument types are
// available, so resolve the obligation on the already-selected variant: when the argument is a
// concrete array-like, the parameter becomes that type; otherwise the obligation stays and
// unification safely rejects a non-array-like argument. The elaboration-chosen overload is left
// untouched — this only narrows, it does not re-select.
function resolveDirectArrayLikeCall(
  expr: Extract<Expr, { kind: "Call" }>,
  ffi: FfiElaboration,
  result: InferResult,
  selected: Set<string>,
  options: ResolveOptions,
  valueRefs: Map<string, JsTypeRef>,
): Expr | undefined {
  if (expr.callee.kind !== "Var") return undefined;
  const found = findVariantByInternalName(ffi.bindings, expr.callee.name);
  if (!found || !typeMentionsArrayLike(found.variant.type)) return undefined;
  const { surfaceName, variant } = found;
  const argTypes = expr.args.map((arg) => {
    const type = inferredType(result, arg);
    return type ? knownTyToTypeExpr(type) : undefined;
  });
  const base = variant.fallible ? unwrapFallibleType(variant.type) : variant.type;
  const resolved = resolveArrayLikeParams(base, argTypes);
  if (typeExprKey(resolved) === typeExprKey(base)) return undefined;
  addVariants(
    ffi.bindings,
    surfaceName,
    variant.memberName,
    variant.target,
    [{
      type: resolved,
      receiverType: variant.receiverType,
      resultRef: variant.resultRef,
      callRef: variant.callRef,
      callbackParamRefs: variant.callbackParamRefs,
      deep: variant.deep,
    }],
    variant.fallible,
    variant.node,
  );
  const specialized = lastVariant(ffi.bindings.get(surfaceName)?.variants ?? []);
  if (!specialized) return undefined;
  selected.add(specialized.internalName);
  return {
    ...expr,
    callee: { kind: "Var", name: specialized.internalName },
    args: expr.args.map((arg) =>
      resolveDelayedExpr(arg, ffi, result, selected, options, valueRefs)
    ),
  };
}

function findVariantByInternalName(
  bindings: Map<string, FfiBinding>,
  internalName: string,
): { surfaceName: string; variant: FfiVariant } | undefined {
  for (const binding of bindings.values()) {
    const variant = binding.variants.find((item) => item.internalName === internalName);
    if (variant) return { surfaceName: binding.surfaceName, variant };
  }
  return undefined;
}

function typeMentionsArrayLike(type: TypeExpr): boolean {
  switch (type.kind) {
    case "TName":
      return type.name === "Js.ArrayLike" || type.args.some(typeMentionsArrayLike);
    case "TTuple":
      return type.items.some(typeMentionsArrayLike);
    case "TFn":
      return type.params.some(typeMentionsArrayLike) || typeMentionsArrayLike(type.result);
    case "TVar":
      return false;
  }
}

function lastVariant(variants: FfiVariant[]): FfiVariant | undefined {
  return variants.at(-1);
}

function typeCallArity(type: TypeExpr): number {
  if (type.kind !== "TFn") return 1;
  return type.params.length === 1 && type.params[0].kind === "TTuple"
    ? type.params[0].items.length
    : type.params.length;
}

function replaceCallResult(type: TypeExpr, result: TypeExpr): TypeExpr {
  return type.kind === "TFn" ? { ...type, result } : result;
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
