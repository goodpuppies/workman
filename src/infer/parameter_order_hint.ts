import { type Expr, pathOf } from "../ast.ts";
import type { FrontendDiagnosticError } from "../diagnostic_model.ts";
import { displayTypeVariables } from "../diagnostic_type_display.ts";
import { numericType } from "../numeric.ts";
import { fresh, prune, show, type Ty, type TypeEnv, typeInfoById, unify } from "../types.ts";
import type { InferContext } from "./context.ts";

/** Probe compatibility on private copies; diagnostic suggestions never bind program types. */
function hintTypeCopy(type: Ty, copies = new Map<Ty, Ty>()): Ty {
  const resolved = prune(type);
  if (
    resolved.tag === "ffi" || resolved.tag === "named" && resolved.foreign ||
    resolved.tag === "var" && (resolved.jsConstraint || resolved.gpuConstraint ||
        resolved.equalityConstraint || resolved.projectionFields?.length)
  ) {
    throw new Error("unsupported callback hint type");
  }
  const previous = copies.get(resolved);
  if (previous) return previous;
  const copy = resolved.tag === "var" ? fresh() : { ...resolved } as Ty;
  copies.set(resolved, copy);
  if (resolved.tag === "var" && copy.tag === "var") copy.numeric = resolved.numeric;
  if (resolved.tag === "fn" && copy.tag === "fn") {
    copy.params = resolved.params.map((param) => hintTypeCopy(param, copies));
    copy.result = hintTypeCopy(resolved.result, copies);
  } else if (resolved.tag === "tuple" && copy.tag === "tuple") {
    copy.items = resolved.items.map((item) => hintTypeCopy(item, copies));
  } else if (resolved.tag === "named" && copy.tag === "named") {
    copy.args = resolved.args.map((arg) => hintTypeCopy(arg, copies));
  } else if (resolved.tag === "struct" && copy.tag === "struct") {
    copy.fields = resolved.fields.map((field) => ({
      ...field,
      type: hintTypeCopy(field.type, copies),
    }));
  }
  return copy;
}

/** A completely inferred callback can reveal a reversal only at the enclosing call constraint. */
export function callbackSignatureOrderHint(
  callback: Expr,
  expected: Ty | undefined,
  callee: Expr,
  context: InferContext,
): ((error: FrontendDiagnosticError) => void) | undefined {
  if (
    callback.kind !== "Lambda" || callback.params.length !== 2 || !expected ||
    !callback.node || callback.params.some((param) => param.pattern.kind !== "PVar") ||
    context.dialect.domain === "gpu" || callback.directives.some((item) => item.name === "gpu")
  ) return;
  const fn = prune(expected);
  if (fn.tag !== "fn" || fn.params.length !== 1) return;
  const domain = prune(fn.params[0]);
  if (domain.tag !== "tuple" || domain.items.length !== 2) return;
  let frozen: Ty;
  try {
    frozen = hintTypeCopy(fn);
  } catch {
    return;
  }
  const expectedRoles = displayTypeVariables(show(domain));
  return (error) => {
    const diagnostic = error.diagnostic;
    const primary = diagnostic.primary;
    const bounds = callback.node!.span;
    if (
      primary.kind !== "source" || primary.span.start < bounds.start ||
      primary.span.end > bounds.end ||
      !["type.call-argument-mismatch", "type.pipe-input-mismatch"].includes(diagnostic.code)
    ) return;
    const inferred = context.types.get(callback);
    const actual = inferred && prune(inferred);
    if (actual?.tag !== "fn" || actual.params.length !== 1) return;
    const inputs = prune(actual.params[0]);
    if (inputs.tag !== "tuple" || inputs.items.length !== 2) return;
    const compatible = (swapped: boolean) => {
      try {
        const copy = hintTypeCopy(actual);
        if (copy.tag !== "fn") return false;
        const args = prune(copy.params[0]);
        if (args.tag !== "tuple") return false;
        if (swapped) args.items.reverse();
        unify(hintTypeCopy(frozen), copy);
        return true;
      } catch {
        return false;
      }
    };
    if (compatible(false) || !compatible(true)) return;
    const names = callback.params.map((param) =>
      param.pattern.kind === "PVar" ? param.pattern.name : ""
    );
    const called = callee.kind === "Var" ? callee.sourceName ?? callee.name : "the callee";
    const id = `callback-parameter-order-${bounds.start}`;
    if (diagnostic.support.entries.some((entry) => entry.id === id)) return;
    diagnostic.support.entries.push({
      kind: "note",
      id,
      message:
        `Possible parameter order issue: ${called} passes ${expectedRoles} to this callback. Did you mean (${
          names[1]
        }, ${names[0]}) => ...?`,
      origin: primary,
    });
  };
}

type ParameterShape =
  | { kind: "record"; label: string; id: number; numericFields: Map<string, string> }
  | { kind: "number"; label: string; candidates: Set<string> };

/** Freeze incoming roles before checking the callback can add constraints to them. */
function parameterShape(type: Ty, typeEnv: TypeEnv): ParameterShape | undefined {
  const resolved = prune(type);
  if (resolved.tag === "var" && resolved.numeric) {
    return {
      kind: "number",
      label: "number",
      candidates: new Set(resolved.numeric.candidates.map((candidate) => candidate.name)),
    };
  }
  const numeric = numericType(resolved);
  if (numeric) {
    return { kind: "number", label: numeric.name, candidates: new Set([numeric.name]) };
  }
  if (resolved.tag !== "named") return undefined;
  const fields = typeInfoById(typeEnv, resolved.id)?.recordFields;
  if (!fields) return undefined;
  return {
    kind: "record",
    id: resolved.id,
    label: displayTypeVariables(show(resolved)),
    numericFields: new Map(fields.flatMap((field) => {
      const numeric = numericType(prune(field.type));
      return numeric ? [[field.name, numeric.name] as const] : [];
    })),
  };
}

/**
 * A numeric field read from the numeric parameter, compared with the record parameter,
 * is evidence for a possible swap. Do not retry inference or guess from binder names.
 */
export function callbackParameterOrderHint(
  callback: Expr,
  expected: Ty | undefined,
  callee: Expr,
  context: InferContext,
): ((error: FrontendDiagnosticError) => void) | undefined {
  if (
    callback.kind !== "Lambda" || callback.params.length !== 2 || !expected ||
    context.dialect.domain === "gpu" || callback.directives.some((item) => item.name === "gpu") ||
    callback.params.some((param) => param.pattern.kind !== "PVar")
  ) return undefined;
  const fn = prune(expected);
  if (fn.tag !== "fn" || fn.params.length !== 1) return undefined;
  const input = prune(fn.params[0]);
  if (input.tag !== "tuple" || input.items.length !== 2) return undefined;
  const shapes = input.items.map((type) => parameterShape(type, context.typeEnv));
  const recordAt = shapes.findIndex((shape) => shape?.kind === "record");
  if (recordAt < 0) return undefined;
  const numberAt = 1 - recordAt;
  const record = shapes[recordAt];
  const number = shapes[numberAt];
  if (record?.kind !== "record" || number?.kind !== "number") return undefined;
  const names = callback.params.map((param) =>
    param.pattern.kind === "PVar" ? param.pattern.name : ""
  );
  const firstProjection = context.facts.dottedProjections.length;
  return (error) => {
    const diagnostic = error.diagnostic;
    const primary = diagnostic.primary;
    const frame = diagnostic.failure.frame;
    const violation = diagnostic.failure.violation;
    if (
      primary.kind !== "source" || frame.anchor.kind !== "source" ||
      frame.rule !== "InferBinary.OperatorOperands" || violation.kind !== "contradicted" ||
      !/^operator (?:[<>]=?|[+*/%-]|div|mod)$/.test(frame.subject)
    ) return;
    // The failed equation must actually involve the record role, not an unrelated body error.
    if (
      ![violation.observed.left, violation.observed.right].some((id) => {
        const shape = diagnostic.support.types.find((type) => type.id === id)?.shape;
        return shape?.kind === "named" && shape.typeId === record.id;
      })
    ) return;
    const boundary = frame.anchor.span;
    const recordUse = [...context.types.keys()].find((expr) =>
      expr.kind === "Var" && expr.name === names[recordAt] &&
      expr.node !== undefined && expr.node.span.start >= boundary.start &&
      expr.node.span.end <= boundary.end
    );
    if (!recordUse) return;
    const parameterType = context.facts.patternTypes.get(callback.params[numberAt].pattern);
    if (!parameterType) return;
    const projection = context.facts.dottedProjections.slice(firstProjection).find((fact) => {
      const span = fact.expression.node?.span;
      const fieldType = record.numericFields.get(fact.field);
      const path = pathOf(fact.expression);
      return fact.receiver === names[numberAt] && path.qualifiers.length === 1 &&
        fieldType !== undefined && number.candidates.has(fieldType) && span !== undefined &&
        span.start >= boundary.start && span.end <= boundary.end &&
        prune(fact.receiverType) === prune(parameterType);
    });
    if (!projection) return;
    const id = `callback-parameter-order-${callback.node?.span.start}`;
    if (diagnostic.support.entries.some((entry) => entry.id === id)) return;
    const called = callee.kind === "Var" ? callee.sourceName ?? callee.name : "the callee";
    diagnostic.support.entries.push({
      kind: "note",
      id,
      message: `Possible parameter order issue: ${called} passes (${
        shapes.map((shape) => shape!.label).join(", ")
      }) to this callback. Did you mean (${names[1]}, ${names[0]}) => ...?`,
      origin: primary,
    });
  };
}
