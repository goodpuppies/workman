import { type Expr, pathOf } from "../ast.ts";
import type { FrontendDiagnosticError } from "../diagnostic_model.ts";
import { displayTypeVariables } from "../diagnostic_type_display.ts";
import { numericType } from "../numeric.ts";
import { prune, show, type Ty, type TypeEnv, typeInfoById } from "../types.ts";
import type { InferContext } from "./context.ts";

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
      !/^operator (?:[<>]=?|[+*/%-])$/.test(frame.subject)
    ) return;
    // The failed equation must actually involve the record role, not an unrelated body error.
    if (
      ![violation.observed.left, violation.observed.right].some((id) => {
        const shape = diagnostic.support.types.find((type) => type.id === id)?.shape;
        return shape?.kind === "named" && shape.typeId === record.id;
      })
    ) return;
    const recordUse = [...context.types.keys()].find((expr) =>
      expr.kind === "Var" && expr.name === names[recordAt] &&
      expr.node?.span.start === primary.span.start && expr.node.span.end === primary.span.end
    );
    if (!recordUse) return;
    const parameterType = context.facts.patternTypes.get(callback.params[numberAt].pattern);
    if (!parameterType) return;
    const boundary = frame.anchor.span;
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
