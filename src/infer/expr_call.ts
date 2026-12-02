import { callInvocationPlan, type InvocationPlan } from "../pipe_elaboration.ts";
import { FrontendDiagnosticError } from "../diagnostic_model.ts";
import { type Expr, pathOf } from "../ast.ts";
import {
  addJsConstraint,
  fn,
  fresh,
  freshFfi,
  freshJsNumber,
  instantiateRecordFields,
  isLibraryErrorType,
  JsBoundaryError,
  named,
  prune,
  quoteType,
  Real64Ty,
  show,
  tuple,
  type Ty,
  type TypeEnv,
  typeInfoByName,
  unify,
} from "../types.ts";
import type { Ty as TyNode } from "../types.ts";
import {
  applicationResultSource,
  constrainAt,
  type EvidenceOrigin,
  fnSource,
  sourceAtPath,
  sourceForExpr,
  sourceForTypedExpr,
  tupleSource,
  type TypeProvenance,
  type TypeSource,
} from "./provenance.ts";
import { callArg } from "./shared.ts";
import { basisTypeIsHostOwned } from "../basis_manifest.ts";
import type { InferContext } from "./context.ts";
import { inferExpr } from "./expr.ts";
import { lambdaTypingDialect } from "./expr_lambda.ts";
import { callbackParameterOrderHint, callbackSignatureOrderHint } from "./parameter_order_hint.ts";
import { lookupLongValue } from "./environment.ts";
import { numericType } from "../numeric.ts";
import {
  recordConsumedFfiUse,
  recordExpectedExprType,
  recordExprFact,
  recordFfiFact,
} from "./type_facts.ts";

export function inferCall(
  expr: Extract<Expr, { kind: "Call" }>,
  context: InferContext,
): Ty {
  return inferApplication(callInvocationPlan(expr), context);
}

export function inferApplication(invocation: InvocationPlan, context: InferContext): Ty {
  try {
    return inferApplicationInner(invocation, context);
  } catch (error) {
    if (error instanceof FrontendDiagnosticError) {
      addConstructorPayloadHint(error, invocation, context);
    }
    throw error;
  }
}

/** A nullary constructor used where a unary mapper is required may be missing its payload. */
function addConstructorPayloadHint(
  error: FrontendDiagnosticError,
  invocation: InvocationPlan,
  context: InferContext,
): void {
  const diagnostic = error.diagnostic;
  const violation = diagnostic.failure.violation;
  if (violation.kind !== "contradicted" || diagnostic.primary.kind !== "source") return;
  const types = diagnostic.support.types;
  const observed = [violation.observed.left, violation.observed.right]
    .map((id) => types.find((type) => type.id === id));
  const mapper = observed.find((type) =>
    type?.shape.kind === "function" && type.shape.params.length === 1
  );
  const actual = observed.find((type) => type?.shape.kind === "named");
  if (mapper?.shape.kind !== "function" || actual?.shape.kind !== "named") return;
  const parameterId = mapper.shape.params[0];
  if (invocation.occurrence.kind === "Pipe" && invocation.callee.kind === "Var") {
    const callee = invocation.callee;
    const path = pathOf(callee);
    const binding = path.qualifiers.length > 0
      ? lookupLongValue(context.strEnv, path)
      : context.env.get(path.id);
    const calleeType = context.types.get(callee);
    const resolved = calleeType ? prune(calleeType) : undefined;
    if (
      binding?.status === "constructor" && resolved?.tag === "named" &&
      resolved.id === actual.shape.typeId && callee.node
    ) {
      const parameter = types.find((type) => type.id === parameterId);
      const concrete = parameter && parameter.shape.kind !== "anonymous-var" &&
        parameter.shape.kind !== "named-var";
      diagnostic.support.entries.push({
        kind: "note",
        id: `constructor-pipe-payload-${callee.node.span.start}`,
        message:
          `${callee.name} is declared without a payload, so it cannot accept a piped value.` +
          (concrete ? ` Did you mean to declare ${callee.name}<${parameter.rendered}>?` : ""),
        origin: { ...diagnostic.primary, span: callee.node.span },
      });
      return;
    }
  }
  const actualTypeId = actual.shape.typeId;
  const parameter = types.find((type) => type.id === parameterId);
  if (
    !parameter || parameter.shape.kind === "anonymous-var" || parameter.shape.kind === "named-var"
  ) return;
  const primary = diagnostic.primary;
  const argument = invocation.args.find((argument) => {
    if (argument.kind !== "Var" || !argument.node) return false;
    const span = argument.node.span;
    const atPrimary = primary.span.start >= span.start && primary.span.end <= span.end;
    const hasObservedOrigin = diagnostic.support.entries.some((entry) =>
      entry.kind === "claim" && entry.claim.kind === "has-type" &&
      entry.claim.type === actual.id && entry.origin.kind === "source" &&
      entry.origin.span.start === span.start && entry.origin.span.end === span.end
    );
    if (!atPrimary && !hasObservedOrigin) return false;
    const path = pathOf(argument);
    const binding = path.qualifiers.length > 0
      ? lookupLongValue(context.strEnv, path)
      : context.env.get(path.id);
    const type = context.types.get(argument);
    const resolved = type ? prune(type) : undefined;
    return binding?.status === "constructor" && resolved?.tag === "named" &&
      resolved.id === actualTypeId;
  });
  if (argument?.kind !== "Var") return;
  let payload = parameter.rendered;
  // Qualify the actual expected payload's nominal identity, not another type also named Error.
  if (parameter.shape.kind === "named") {
    const shape = parameter.shape;
    const owner = [...context.strEnv].find(([, environment]) =>
      environment.tyEnv.get(shape.name)?.id === shape.typeId
    );
    if (owner) payload = `${owner[0]}.${payload}`;
  }
  const noteId = `constructor-payload-${argument.node!.span.start}`;
  if (diagnostic.support.entries.some((entry) => entry.id === noteId)) return;
  diagnostic.support.entries.push({
    kind: "note",
    id: noteId,
    message:
      `Did you mean to declare ${argument.name} with a payload, as ${argument.name}<${payload}>?`,
    origin: { ...primary, span: argument.node!.span },
  });
}

function inferApplicationInner(invocation: InvocationPlan, context: InferContext): Ty {
  const expr = invocation.occurrence;
  const calleeExpr = invocation.callee;
  const args = [...invocation.args];
  const isPipe = expr.kind === "Pipe";
  const { env, typeEnv, types, facts, provenance } = context;
  const result = fresh();
  const isPrintCall = calleeExpr.kind === "Var" && calleeExpr.name === "print";
  // An inline pipe stage consumes a value whose type is already available. Establish
  // that input before checking the stage body, so match payloads and nested failures
  // retain the concrete type even when the body fails before the final pipe constraint.
  const pipedInput = isPipe && args.length === 1 && calleeExpr.kind === "Lambda" &&
      lambdaTypingDialect(calleeExpr, context.dialect).domain !== "gpu"
    ? inferExpr(args[0], context)
    : undefined;
  const callee = inferExpr(
    calleeExpr,
    context,
    undefined,
    pipedInput && calleeExpr.kind === "Lambda"
      ? contextualCallArguments(pipedInput, calleeExpr.params.length)
      : undefined,
  );
  const calleeProvenance = calleeExpr.kind === "Var"
    ? (env.get(calleeExpr.name)?.provenance ?? [])
    : [];
  const calleeFn = prune(callee);
  const cImport = calleeExpr.kind === "Var" && (
    env.get(calleeExpr.name)?.cImport ||
    lookupLongValue(context.strEnv, pathOf(calleeExpr))?.cImport
  );
  if (
    awaitsForeignCallee(calleeFn, facts) ||
    calleeFn.tag === "named" && calleeFn.foreignKey?.startsWith("callable:")
  ) {
    const argTypes = args.map((argument) => inferExpr(argument, context));
    const placeholder = freshFfi("call", callee, [], argTypes, expr.node);
    if (placeholder.tag === "ffi") {
      recordFfiFact(facts, {
        id: placeholder.id,
        kind: "call",
        receiver: callee,
        path: [],
        args: argTypes,
        expr,
        placeholder,
        status: "unresolved",
        instantiated: placeholder,
        origin: { source: "synthetic" },
      });
    }
    return placeholder;
  }
  if (calleeFn.tag === "fn" && calleeFn.params.length === 1) {
    const expectedArg = prune(calleeFn.params[0]);
    if (args.length === 1) {
      recordExpectedExprType(facts, args[0], expectedArg);
    } else if (expectedArg.tag === "tuple" && expectedArg.items.length === args.length) {
      args.forEach((arg, index) => recordExpectedExprType(facts, arg, expectedArg.items[index]));
    }
  }
  const expectedArgs = calleeFn.tag === "fn" && calleeFn.params.length === 1
    ? contextualCallArguments(calleeFn.params[0], args.length)
    : [];
  // Reflected helpers have no authored parameter declaration. The requirement belongs
  // to the argument at this use, rather than the generated import's whole pipe span.
  const reflectedParameterSource = isJsImportCallee(calleeExpr, context) &&
      calleeExpr.kind === "Var" && calleeExpr.sourceName &&
      !env.get(calleeExpr.name)?.declaredJsImport && expectedArgs.length === args.length
    ? reflectedArgumentSource(calleeExpr.sourceName, args, expectedArgs)
    : undefined;
  const signatureOrderHints: ((error: FrontendDiagnosticError) => void)[] = [];
  const argTypes: Ty[] = [];
  for (const [index, argument] of args.entries()) {
    const signatureHint = callbackSignatureOrderHint(
      argument,
      expectedArgs[index],
      calleeExpr,
      context,
    );
    if (signatureHint) signatureOrderHints.push(signatureHint);
    const orderHint = callbackParameterOrderHint(
      argument,
      expectedArgs[index],
      calleeExpr,
      context,
    );
    let argumentType: Ty;
    try {
      argumentType = index === 0 && pipedInput
        ? pipedInput
        : inferExpr(argument, context, expectedArgs[index]);
    } catch (error) {
      if (error instanceof FrontendDiagnosticError) orderHint?.(error);
      throw error;
    }
    recordConsumedFfiUse(facts, argumentType, {
      kind: isPipe && index === 0 ? "pipe" : "call",
      message: isPipe && index === 0
        ? "cannot pipe unresolved JS FFI result before FFI reflection resolves the member access"
        : "cannot pass unresolved JS FFI result as a call argument before FFI reflection resolves the member access",
    });
    argTypes.push(argumentType);
    // Establish earlier arguments before checking later callbacks. The final
    // whole-application constraint still owns the authored collision diagnostic.
    if (index < args.length - 1 && expectedArgs[index]) {
      const actual = isJsImportCallee(calleeExpr, context)
        ? jsImportActualArg(expectedArgs[index]!, argumentType, typeEnv, undefined, true, !cImport)
        : argumentType;
      const parameterSource = reflectedParameterSource ?? sourceAtPath(
        sourceForTypedExpr(calleeExpr, callee, provenance),
        [{ kind: "fn-param", index: 0 }],
      );
      const slotSource = sourceAtPath(parameterSource, [{ kind: "tuple-item", index }]) ??
        parameterSource;
      try {
        constrainAt(expectedArgs[index]!, actual, argument, undefined, [], provenance, {
          message: "call argument",
          node: argument.node,
          span: argument.node?.span,
        }, {
          sources: {
            left: slotSource,
            right: sourceForTypedExpr(argument, argumentType, provenance, "call argument"),
          },
        });
      } catch (error) {
        if (!(error instanceof FrontendDiagnosticError)) throw error;
        const partial = [...argTypes, ...args.slice(index + 1).map(() => fresh())];
        if (isPipe) {
          return constrainPipe(
            expr,
            callee,
            callArg(partial),
            provenance,
            calleeExpr,
            args,
            partial,
          );
        }
        const calleeSource = sourceForTypedExpr(
          calleeExpr,
          callee,
          provenance,
          calleeExpr.kind === "Var" ? calleeExpr.sourceName ?? calleeExpr.name : "callee",
        );
        // Same evidence as the whole-application constraint below, so a callee whose type came
        // from a call with missing arguments still blames that call.
        const calleeRelated = calleeFn.tag === "fn" ? callCalleeRelated(calleeExpr, calleeFn) : [];
        const partialArg = callArg(partial);
        constrainAt(
          calleeFn.tag === "fn" ? calleeFn.params[0] : callee,
          partialArg,
          expr,
          undefined,
          [...calleeRelated, ...calleeProvenance],
          provenance,
          {
            message: "call argument",
            node: expr.node,
            span: expr.node?.span,
            primary: true,
            ...(calleeFn.tag === "fn"
              ? {
                expectedCallTupleShape: callArity(calleeFn.params[0]),
                actualCallTupleShape: callArity(partialArg),
                callDepth: maxCallDepth([...calleeRelated, ...calleeProvenance]) + 1,
              }
              : {}),
          },
          {
            primarySource: "right",
            sources: {
              left: reflectedParameterSource ??
                sourceAtPath(calleeSource, [{ kind: "fn-param", index: 0 }]),
              right: callArgSource(args, partial, provenance),
            },
            premise: {
              code: "type.call-argument-mismatch",
              rule: "InferCall.Argument",
              role: "argument matches parameter",
              subject: "call argument",
              leftRole: "parameter",
              rightRole: "argument",
            },
          },
        );
        throw error;
      }
    }
  }
  const arg = callArg(argTypes);
  if (calleeFn.tag === "fn" && calleeFn.params.length === 1) {
    const argExpr = args.length === 1 ? args[0] : expr;
    const calleeRelated = callCalleeRelated(calleeExpr, calleeFn);
    const callDepth = maxCallDepth([...calleeRelated, ...calleeProvenance]) + 1;
    const isJsImport = isJsImportCallee(calleeExpr, context);
    const expectedArg = calleeFn.params[0];
    let jsBoundaryVar = false;
    const actualArg = isJsImport
      ? jsImportActualArg(
        calleeFn.params[0],
        arg,
        typeEnv,
        () => {
          jsBoundaryVar = true;
        },
        true,
        !cImport,
      )
      : arg;
    if (jsBoundaryVar) {
      // The broad Js.Value signature is instantiated per call site: record the callee at this
      // call with the caller's own argument type so tooling shows the specialized signature.
      types.set(calleeExpr, fn([arg], calleeFn.result));
      recordExprFact(facts, calleeExpr, {
        subject: "expr",
        instantiated: fn([arg], calleeFn.result),
      });
    }
    const calleeSource = sourceForTypedExpr(
      calleeExpr,
      callee,
      provenance,
      calleeExpr.kind === "Var" ? calleeExpr.sourceName ?? calleeExpr.name : "callee",
    );
    const argumentSources = {
      primarySource: "right" as const,
      sources: {
        left: reflectedParameterSource ??
          sourceAtPath(calleeSource, [{ kind: "fn-param", index: 0 }]),
        right: callArgSource(args, argTypes, provenance),
      },
    };
    try {
      if (isPipe) {
        constrainPipe(expr, callee, actualArg, provenance, calleeExpr, args, argTypes);
      } else {
        constrainAt(
          expectedArg,
          actualArg,
          argExpr,
          undefined,
          [...calleeRelated, ...calleeProvenance],
          provenance,
          {
            message: "call argument",
            node: expr.node,
            span: expr.node?.span,
            primary: true,
            expectedCallTupleShape: callArity(calleeFn.params[0]),
            actualCallTupleShape: callArity(arg),
            callDepth,
          },
          {
            ...argumentSources,
            premise: {
              code: "type.call-argument-mismatch",
              rule: "InferCall.Argument",
              role: "argument matches parameter",
              subject: "call argument",
              leftRole: "parameter",
              rightRole: "argument",
            },
          },
        );
      }
    } catch (error) {
      if (error instanceof FrontendDiagnosticError) {
        signatureOrderHints.forEach((hint) => hint(error));
      }
      throw error;
    }
    if (isPrintCall) assertPrintable(arg);
    // A declared unsafe import's signature is itself the trusted representation claim, so its
    // arguments are not checked against what reflection could represent.
    if (isJsImport && !env.get((calleeExpr as { name: string }).name)?.declaredJsImport) {
      assertJsCompatible(arg, typeEnv);
    }
    constrainAt(
      result,
      calleeFn.result,
      expr,
      undefined,
      [],
      provenance,
      {
        message: "call result",
        node: expr.node,
        span: expr.node?.span,
      },
      {
        premise: {
          rule: "InferCall.Result",
          role: "call result matches callee result",
          subject: "call result",
          leftRole: "call result",
          rightRole: "callee result",
        },
        sources: {
          right: hasConcreteLibraryError(calleeFn.result)
            ? applicationResultSource(
              expr,
              calleeFn.result,
              provenance,
              sourceAtPath(calleeSource, [{ kind: "fn-result" }]) ?? calleeSource,
            )
            : sourceAtPath(calleeSource, [{ kind: "fn-result" }]) ?? calleeSource,
        },
      },
    );
  } else {
    // The callee is still unknown, so a caller can still add `!` to this result, even after the body
    // binds it to a concrete type.
    (result as { linked?: boolean }).linked = true;
    const callDepth =
      maxCallDepth([...callCalleeRelated(calleeExpr, callee), ...calleeProvenance]) + 1;
    if (isPipe) {
      constrainAt(
        result,
        constrainPipe(expr, callee, arg, provenance, calleeExpr, args, argTypes),
        expr,
      );
    } else {
      constrainAt(
        callee,
        fn([arg], result),
        expr,
        undefined,
        [...callCalleeRelated(calleeExpr, callee), ...calleeProvenance],
        provenance,
        {
          message: "call argument",
          node: expr.node,
          span: expr.node?.span,
          primary: true,
          expectedCallTupleShape: 1,
          actualCallTupleShape: 1,
          callDepth,
        },
        {
          sources: {
            left: sourceForTypedExpr(
              calleeExpr,
              callee,
              provenance,
              calleeExpr.kind === "Var" ? calleeExpr.sourceName ?? calleeExpr.name : "callee",
            ),
            right: fnSource([callArgSource(args, argTypes, provenance)]),
          },
          premise: {
            rule: "InferCall.CalleeCallable",
            role: "callee is callable",
            subject: "call callee",
            leftRole: "callee",
            rightRole: "function type",
          },
        },
      );
    }
  }
  if (isPipe) {
    // Only the type is refined here: a constructor stage has to stay a constructor for lowering.
    recordExprFact(facts, calleeExpr, {
      subject: facts.expressions.get(calleeExpr)?.subject ?? "expr",
      instantiated: fn([arg], result),
    });
  }
  return result;
}

function reflectedArgumentSource(
  calleeName: string,
  args: Expr[],
  expectedArgs: (Ty | undefined)[],
): TypeSource {
  const items = args.map((arg, index) => ({
    ...sourceForExpr(
      arg,
      `${arg.kind === "Var" ? arg.sourceName ?? arg.name : "argument"} required by ${calleeName}`,
    ),
    type: expectedArgs[index],
  }));
  return items.length === 1 ? items[0] : tupleSource(items);
}

// A tuple/record destructure may constrain an unresolved FFI result before its
// callable slot has a foreign type. Defer applications of those slots rather
// than committing all uses to one native HM function signature.
function awaitsForeignCallee(type: Ty, facts: InferContext["facts"]): boolean {
  if (type.tag === "ffi") return true;
  if (type.tag !== "var") return false;
  const contains = (candidate: Ty, seen: Set<Ty>): boolean => {
    const current = prune(candidate);
    if (current === type) return true;
    if (seen.has(current)) return false;
    seen.add(current);
    if (current.tag === "tuple") return current.items.some((item) => contains(item, seen));
    if (current.tag === "named") return current.args.some((item) => contains(item, seen));
    if (current.tag === "struct") return current.fields.some((field) => contains(field.type, seen));
    return false;
  };
  return [...facts.ffi.values()].some((fact) =>
    fact.status === "unresolved" &&
    fact.placeholder?.constraints?.some((constraint) => contains(constraint, new Set()))
  );
}

// A concrete library error is introduced at the API use. Generic result components
// keep their existing provenance, including types supplied later by user annotations.
function hasConcreteLibraryError(type: Ty, seen = new Set<Ty>()): boolean {
  const value = prune(type);
  if (seen.has(value)) return false;
  seen.add(value);
  if (value.tag === "named") {
    return isLibraryErrorType(value.id) ||
      value.args.some((arg) => hasConcreteLibraryError(arg, seen));
  }
  if (value.tag === "fn") return hasConcreteLibraryError(value.result, seen);
  if (value.tag === "tuple") return value.items.some((item) => hasConcreteLibraryError(item, seen));
  return false;
}

function contextualCallArguments(parameter: Ty, argumentCount: number): (Ty | undefined)[] {
  if (argumentCount === 1) return [parameter];
  const target = prune(parameter);
  return target.tag === "tuple" && target.items.length === argumentCount ? target.items : [];
}

function callArgSource(
  args: Expr[],
  types: Ty[],
  provenance: TypeProvenance,
) {
  if (args.length === 1) return sourceForTypedExpr(args[0], types[0], provenance, "argument");
  return tupleSource(
    args.map((arg, index) =>
      sourceForTypedExpr(arg, types[index], provenance, `argument ${index + 1}`)
    ),
  );
}

export function ffiGetResultTy(typeEnv: TypeEnv, value: Ty): Ty {
  const result = typeInfoByName(typeEnv, "Result");
  const jsError = typeInfoByName(typeEnv, "Js.Error");
  if (!result || !jsError) throw new Error("unknown FFI result basis type");
  return named(result, [value, named(jsError)]);
}

function isPrim(type: Ty, name: string): boolean {
  return type.tag === "prim" && type.name === name;
}

/** A call to a JS import, named directly (`max`) or through its namespace (`Raylib.H.DrawRectangle`). */
function isJsImportCallee(callee: Expr, context: InferContext): boolean {
  if (callee.kind !== "Var") return false;
  if (context.env.get(callee.name)?.jsImport) return true;
  const path = pathOf(callee);
  return path.qualifiers.length > 0 && context.strEnv.has(path.qualifiers[0]) &&
    !!lookupLongValue(context.strEnv, path)?.jsImport;
}

function jsImportActualArg(
  expected: Ty,
  actual: Ty,
  typeEnv: TypeEnv,
  onJsBoundaryVar?: () => void,
  intoJs = true,
  numericArguments = true,
): Ty {
  const expectedType = prune(expected);
  let actualType = prune(actual);
  // An undecided numeric literal or operator at a Js.Value position is a JS number, so it is
  // Number here, as it was before numeric literals could also be I32.
  if (actualType.tag === "var" && actualType.numeric && isJsValueType(expectedType, typeEnv)) {
    unify(actualType, Real64Ty);
    actualType = prune(actualType);
  }
  // JS number parameters accept numeric WM values without changing their WM type.
  // Wide integers are converted exactly by the emitted boundary adapter.
  if (intoJs && isPrim(expectedType, "Real64.Real") && numericArguments) {
    if (numericType(actualType)) return expectedType;
    if (actualType.tag === "var") {
      unify(actualType, freshJsNumber());
      return expectedType;
    }
  }
  if (
    intoJs && !numericArguments && isPrim(expectedType, "Real64.Real") &&
    isPrim(actualType, "Int32.Int")
  ) return expectedType;
  if (isJsArrayType(expectedType, typeEnv) && isJsArrayType(actualType, typeEnv)) {
    if (expectedType.tag === "named" && actualType.tag === "named") {
      return {
        ...actualType,
        args: actualType.args.map((item, index) =>
          jsImportActualArg(
            expectedType.args[index] ?? item,
            item,
            typeEnv,
            onJsBoundaryVar,
            intoJs,
            numericArguments,
          )
        ),
      };
    }
  }
  if (
    isJsArrayType(expectedType, typeEnv) &&
    (isJsValueType(actualType, typeEnv) || isJsObjectLikeType(actualType, typeEnv))
  ) {
    return expectedType;
  }
  if (isJsObjectType(expectedType, typeEnv) && isJsObjectLikeType(actualType, typeEnv)) {
    const jsObject = typeInfoByName(typeEnv, "Js.Object");
    if (!jsObject) throw new Error("unknown type Js.Object");
    return named(jsObject);
  }
  if (isJsObjectType(expectedType, typeEnv) && isJsValueType(actualType, typeEnv)) {
    const jsObject = typeInfoByName(typeEnv, "Js.Object");
    if (!jsObject) throw new Error("unknown type Js.Object");
    return named(jsObject);
  }
  if (isForeignObjectType(expectedType, typeEnv) && isJsObjectType(actualType, typeEnv)) {
    return expectedType;
  }
  if (
    isJsValueType(expectedType, typeEnv) &&
    (isJsObjectLikeType(actualType, typeEnv) || isJsPrimitiveType(actualType) ||
      actualType.tag === "fn")
  ) {
    const jsValue = typeInfoByName(typeEnv, "Js.Value");
    if (!jsValue) throw new Error("unknown type Js.Value");
    return named(jsValue);
  }
  if (intoJs && isJsValueType(expectedType, typeEnv) && actualType.tag === "var") {
    // Js.Value is an opaque foreign unknown, not a type the program's values should unify
    // with. A Workman value flowing into a Js.Value parameter keeps its variable monomorphic
    // and pending: ordinary call-site constraints must instantiate it with one concrete
    // JS-representable shape, checked when that happens. Positions where JS supplies the
    // value (callback parameters) are genuinely opaque and unify with Js.Value as usual.
    addJsConstraint(actualType, (bound) => {
      try {
        assertJsCompatible(bound, typeEnv);
      } catch (error) {
        throw new JsBoundaryError(error instanceof Error ? error.message : String(error));
      }
    });
    onJsBoundaryVar?.();
    return expectedType;
  }
  if (expectedType.tag === "fn" && actualType.tag === "fn") {
    return fn(
      actualType.params.map((param, i) =>
        jsImportActualArg(
          expectedType.params[i] ?? param,
          param,
          typeEnv,
          onJsBoundaryVar,
          !intoJs,
          numericArguments,
        )
      ),
      jsImportActualArg(
        expectedType.result,
        actualType.result,
        typeEnv,
        onJsBoundaryVar,
        intoJs,
        numericArguments,
      ),
    );
  }
  if (expectedType.tag === "tuple" && actualType.tag === "tuple") {
    return tuple(
      actualType.items.map((item, i) =>
        jsImportActualArg(
          expectedType.items[i] ?? item,
          item,
          typeEnv,
          onJsBoundaryVar,
          intoJs,
          numericArguments,
        )
      ),
    );
  }
  if (
    expectedType.tag === "named" && actualType.tag === "named" && expectedType.id === actualType.id
  ) {
    return {
      ...actualType,
      args: actualType.args.map((item, i) =>
        jsImportActualArg(
          expectedType.args[i] ?? item,
          item,
          typeEnv,
          onJsBoundaryVar,
          intoJs,
          numericArguments,
        )
      ),
    };
  }
  return actualType;
}

function isForeignObjectType(type: Ty, typeEnv: TypeEnv): boolean {
  const t = prune(type);
  return t.tag === "named" && Boolean(t.foreign || typeInfoByName(typeEnv, t.name)?.foreign);
}

function isJsObjectLikeType(type: Ty, typeEnv: TypeEnv): boolean {
  const t = prune(type);
  return isJsObjectType(t, typeEnv) || isJsArrayType(t, typeEnv) || isJsDictType(t, typeEnv) ||
    isJsPromiseType(t, typeEnv) || isTaskType(t, typeEnv) || isForeignObjectType(t, typeEnv) ||
    isRecordType(t, typeEnv);
}

function isJsObjectType(type: Ty, typeEnv: TypeEnv): boolean {
  const t = prune(type);
  return t.tag === "named" && t.id === typeInfoByName(typeEnv, "Js.Object")?.id;
}

function isJsValueType(type: Ty, typeEnv: TypeEnv): boolean {
  const t = prune(type);
  return t.tag === "named" && t.id === typeInfoByName(typeEnv, "Js.Value")?.id;
}

function isJsArrayType(type: Ty, typeEnv: TypeEnv): boolean {
  const t = prune(type);
  return t.tag === "named" && t.id === typeInfoByName(typeEnv, "Js.Array")?.id;
}

function isJsDictType(type: Ty, typeEnv: TypeEnv): boolean {
  const t = prune(type);
  return t.tag === "named" && t.id === typeInfoByName(typeEnv, "Js.Dict")?.id;
}

function isJsPromiseType(type: Ty, typeEnv: TypeEnv): boolean {
  const t = prune(type);
  return t.tag === "named" && t.id === typeInfoByName(typeEnv, "Js.Promise")?.id;
}

function isTaskType(type: Ty, typeEnv: TypeEnv): boolean {
  const t = prune(type);
  return t.tag === "named" && t.id === typeInfoByName(typeEnv, "Task")?.id;
}

function isRecordType(type: Ty, typeEnv: TypeEnv): boolean {
  const t = prune(type);
  return t.tag === "named" && Boolean(typeInfoByName(typeEnv, t.name)?.recordFields);
}

function isJsPrimitiveType(type: Ty): boolean {
  const t = prune(type);
  if (numericType(t)) return true;
  return t.tag === "prim" &&
    (t.name === "String" || t.name === "Real64.Real" || t.name === "Int32.Int" ||
      t.name === "Bool" || t.name === "Void");
}

function assertPrintable(type: Ty) {
  if (containsNamedType(type, "Js.Error")) {
    throw new Error(`print requires an already-handled value, got ${quoteType(type)}`);
  }
}

function assertJsCompatible(type: Ty, typeEnv: TypeEnv) {
  const t = prune(type);
  switch (t.tag) {
    case "prim":
    case "var":
      return;
    case "fn":
      t.params.forEach((param) => assertJsCompatible(param, typeEnv));
      assertJsCompatible(t.result, typeEnv);
      return;
    case "tuple":
      t.items.forEach((item) => assertJsCompatible(item, typeEnv));
      return;
    case "struct":
      t.fields.forEach((field) => assertJsCompatible(field.type, typeEnv));
      return;
    case "named":
      if (numericType(t)) return;
      if (
        t.name === "Js.Value" || t.name === "Js.Object" || t.name === "Js.Error" ||
        t.name === "Js.ArrayLike"
      ) return;
      if (t.name === "Js.Array" && t.args.length === 1) {
        assertJsCompatible(t.args[0], typeEnv);
        return;
      }
      if (t.name === "Js.Dict" && t.args.length === 1) {
        assertJsCompatible(t.args[0], typeEnv);
        return;
      }
      if (t.name === "Js.Promise" && t.args.length === 1) {
        assertJsCompatible(t.args[0], typeEnv);
        return;
      }
      if (t.name === "Task" && t.args.length === 2) {
        assertJsCompatible(t.args[0], typeEnv);
        assertJsCompatible(t.args[1], typeEnv);
        return;
      }
      const record = t.definition ?? typeInfoByName(typeEnv, t.name);
      if (record?.recordFields) {
        for (const field of instantiateRecordFields(record, t.args)) {
          assertJsCompatible(field.type, typeEnv);
        }
        return;
      }
      if (t.foreign || typeInfoByName(typeEnv, t.name)?.foreign) return;
      if (basisTypeIsHostOwned(t.name) && t.id === typeInfoByName(typeEnv, t.name)?.id) return;
      if (t.name === "Ptr" && t.args.length === 1) {
        assertJsCompatible(t.args[0], typeEnv);
        return;
      }
      if (t.name === "Option" && t.args.length === 1) {
        assertJsCompatible(t.args[0], typeEnv);
        return;
      }
      throw new Error(`cannot pass ${quoteType(t)} to JS FFI call`);
  }
}

function containsNamedType(type: Ty, name: string): boolean {
  const target = prune(type);
  if (target.tag === "named") {
    return target.name === name || target.args.some((arg) => containsNamedType(arg, name));
  }
  if (target.tag === "fn") {
    return target.params.some((param) => containsNamedType(param, name)) ||
      containsNamedType(target.result, name);
  }
  if (target.tag === "tuple") return target.items.some((item) => containsNamedType(item, name));
  if (target.tag === "struct") {
    return target.fields.some((field) => containsNamedType(field.type, name));
  }
  return false;
}

export function callArity(type: TyNode): number {
  const t = prune(type);
  if (t.tag === "prim" && t.name === "Void") return 0;
  if (t.tag === "tuple") return t.items.length;
  return 1;
}

export function maxCallDepth(origins: EvidenceOrigin[]): number {
  return origins.reduce((max, item) => Math.max(max, item.callDepth ?? 0), 0);
}

export function callCalleeRelated(callee: Expr, type: Ty): EvidenceOrigin[] {
  if (!callee.node) return [];
  const name = callee.kind === "Var" ? callee.sourceName ?? callee.name : "callee";
  return [{
    signature: { name, type },
    // Rendered only if a diagnostic reads it, which is rare, while every call builds this.
    get message() {
      return callee.kind === "Var" ? `callee ${name}: ${show(type)}` : `callee: ${show(type)}`;
    },
    node: callee.node,
    span: callee.node.span,
  }];
}

function constrainPipe(
  expr: Extract<Expr, { kind: "Pipe" }>,
  calleeType: Ty,
  argType: Ty,
  provenance: TypeProvenance,
  callee: Expr,
  argExprs: Expr[],
  argTypes: Ty[],
): Ty {
  const result = fresh();
  const expected = fn([argType], result);
  const typedCalleeSource = sourceForTypedExpr(
    callee,
    calleeType,
    provenance,
    callee.kind === "Var" ? callee.name : "callee",
  );
  const calleeFn = prune(calleeType);
  const calleeSource = argExprs.length > 1 || callee.kind !== "Var"
    ? typedCalleeSource
    : sourceForExpr(callee, callee.name);
  constrainAt(
    calleeType,
    expected,
    expr,
    undefined,
    [],
    provenance,
    {
      message: callee.kind === "Var" ? `${callee.name} pipe` : "pipe",
      node: expr.node,
      span: expr.node?.span,
      primary: true,
      expectedCallTupleShape: callArity(argType),
      actualCallTupleShape: callArity(argType),
      callDepth: 0,
    },
    {
      primarySource: argExprs.length > 1 ? "right" : undefined,
      premise: {
        code: "type.pipe-input-mismatch",
        rule: "InferPipe.StepInput",
        role: "pipe output matches next function input",
        subject: callee.kind === "Var" ? callee.name : "pipe",
        leftRole: "callee",
        rightRole: "pipe function",
      },
      sources: {
        left: calleeFn.tag === "fn"
          ? {
            ...calleeSource,
            fnResult: applicationResultSource(
              expr,
              calleeFn.result,
              provenance,
              sourceAtPath(typedCalleeSource, [{ kind: "fn-result" }]),
            ),
          }
          : calleeSource,
        right: fnSource(
          [pipeArgSource(argExprs, argTypes, provenance)],
          sourceForExpr(expr, "pipe result"),
        ),
      },
      context: (path) => pipeContext(callee, path),
    },
  );
  return result;
}

function pipeArgSource(args: Expr[], types: Ty[], provenance: TypeProvenance) {
  if (args.length === 1) return sourceForTypedExpr(args[0], types[0], provenance, "piped value");
  return tupleSource(
    args.map((arg, index) =>
      sourceForTypedExpr(
        arg,
        types[index],
        provenance,
        index === 0 ? "piped value" : `argument ${index}`,
      )
    ),
  );
}

function pipeContext(callee: Expr, path: import("../type_diff.ts").DiffPath): string | undefined {
  const name = callee.kind === "Var" ? callee.name : "pipe";
  const param = path[0];
  if (!param || param.kind !== "fn-param" || param.index !== 0) return name;
  const tupleItem = path[1];
  const afterTuple = tupleItem?.kind === "tuple-item" ? path.slice(2) : path.slice(1);
  const source = tupleItem?.kind === "tuple-item" && tupleItem.index > 0
    ? `argument ${tupleItem.index}`
    : "piped value";
  if (afterTuple.some((segment) => segment.kind === "fn-result")) {
    return `${name} callback result`;
  }
  return `${name} ${source}`;
}
