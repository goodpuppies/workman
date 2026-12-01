import { sequenceType, sequenceView } from "../taint.ts";
import { setMatchArm } from "./patterns.ts";
import type { Decl, Expr, Param } from "../ast.ts";
import { diagnosticError, warningDiagnostic } from "../diagnostic_model.ts";
import {
  cloneTypeEnv,
  type Env,
  fn,
  fresh,
  instantiate,
  knownTypeIds,
  named,
  prune,
  quoteType,
  type Scheme,
  tuple,
  type Ty,
  type TypeDeclInfo,
  type TypeEnv,
  typeInfoByName,
} from "../types.ts";
import { isDecl, resultExpr } from "./ast_utils.ts";
import { deriveInferContext, type InferContext } from "./context.ts";
import { inferDecl, predeclareTypeGroup } from "./decl.ts";
import { assertEqualityType } from "./equality.ts";
import { checkExhaustive, mentionsLocalType } from "./exhaustiveness.ts";
import { warnRedundantMatchArms } from "./decl_helpers.ts";
import { inferPattern } from "./patterns.ts";
import {
  constrainAt,
  fnSource,
  sourceForExpr,
  sourceForTypedExpr,
  tupleSource,
  type TypeProvenance,
  type TypeSource,
} from "./provenance.ts";
import { carrierContext, type CarrierPeel, peelCarrier, rewrapCarrier } from "./carriers.ts";
import { inferExpr } from "./expr.ts";
import { inferApplication } from "./expr_call.ts";
import { pipeInvocationPlan } from "../pipe_elaboration.ts";
import { inferDomainInvocation } from "./invocation.ts";
import {
  recordConsumedFfiUse,
  recordExpectedExprType,
  recordExprFact,
  recordPrimitiveCarrierFact,
  type TypeFacts,
} from "./type_facts.ts";

export function inferMatch(
  expr: Extract<Expr, { kind: "Match" }>,
  context: InferContext,
): Ty {
  const { env, typeEnv, strEnv, adts, facts, warnings, diagnostics, provenance } = context;
  const valueType = inferExpr(expr.value, context);
  recordConsumedFfiUse(facts, valueType, {
    kind: "match",
    message:
      "cannot match unresolved JS FFI result before FFI reflection resolves the member access",
  });
  const result = fresh();
  const previousArmSources: TypeSource[] = [];
  for (const arm of expr.arms) {
    const local = new Map(env);
    const previousArm = setMatchArm(true);
    try {
      inferPattern(
        arm.pattern,
        valueType,
        local,
        typeEnv,
        strEnv,
        adts,
        new Set(),
        facts,
        provenance,
        sourceForTypedExpr(expr.value, valueType, provenance, "match input"),
        (expression) => inferExpr(expression, context),
      );
    } finally {
      setMatchArm(previousArm);
    }
    recordExpectedExprType(facts, arm.body, result);
    const armType = inferExpr(arm.body, deriveInferContext(context, { env: local }));
    const armSource = sourceForTypedExpr(arm.body, armType, provenance, "match arm result");
    const unwrap = returnedConstructorPayload(arm, valueType);
    const previousUnwrap = previousArmSources.find((source) => source.payloadReturn)?.payloadReturn;
    const payloadReturn = unwrap
      ? { ...unwrap, wrapped: previousArmSources.at(-1)?.origin }
      : previousUnwrap && { ...previousUnwrap, wrapped: armSource.origin };
    armSource.payloadReturn = payloadReturn;
    const participant: TypeSource = {
      ...sourceForTypedExpr(arm.body, armType, provenance, "earlier match arm"),
      type: snapshotType(armType),
      derivedFrom: undefined,
      payloadReturn: unwrap,
    };
    try {
      constrainAt(
        result,
        armType,
        arm.body,
        undefined,
        [],
        provenance,
        {
          message: "match arm result",
          node: arm.body.node,
          span: arm.body.node?.span,
        },
        {
          premise: {
            code: "type.match-arm-results-disagree",
            rule: "InferMatch.ArmsSameType",
            role: "match arm result agrees with previous arms",
            subject: "match arm result",
            leftRole: "match result",
            rightRole: "arm result",
          },
          sources: {
            left: {
              origin: {
                message: "match result established by previous arms",
                node: expr.node,
                span: expr.node?.span,
              },
              type: result,
              provenance,
              related: previousArmSources,
              payloadReturn,
            },
            right: armSource,
          },
        },
      );
    } catch (error) {
      if (!context.recover || !isEmptyBlock(arm.body)) throw error;
      const diagnostic = diagnosticError(error, arm.body.node).diagnostic;
      if (diagnostic.code !== "type.match-arm-results-disagree") throw error;
      diagnostics.push(diagnostic);
      const emptyBlock = arm.body;
      const anchor = Math.max(
        emptyBlock.node?.span.start ?? 0,
        (emptyBlock.node?.span.end ?? 1) - 1,
      );
      const point = {
        line: emptyBlock.result.node?.span.line ?? emptyBlock.node?.span.line ?? 1,
        col: emptyBlock.result.node?.span.col ?? emptyBlock.node?.span.col ?? 0,
        start: anchor,
        end: anchor,
      };
      const recoveryHole = {
        id: emptyBlock.result.node?.id ?? emptyBlock.node?.id ?? -1,
        anchor,
        diagnosticCode: diagnostic.code,
      };
      const synthetic: Expr = {
        kind: "Panic",
        hole: true,
        recoveryHole,
        message: {
          kind: "String",
          value: "inferred recovery hole",
          node: { id: recoveryHole.id, span: point },
        },
        node: { id: recoveryHole.id, span: point },
      };
      arm.body = synthetic;
      recordExpectedExprType(facts, synthetic, result);
      const holeType = inferExpr(synthetic, deriveInferContext(context, { env: local }));
      constrainAt(result, holeType, synthetic, undefined, [], provenance);
    }
    previousArmSources.push(participant);
  }
  const armPatterns = expr.arms.map((arm) => arm.pattern);
  warnRedundantMatchArms(armPatterns, valueType, typeEnv, adts, warnings, diagnostics);
  const exhaustiveWarning = checkExhaustive(armPatterns, valueType, typeEnv, adts);
  if (exhaustiveWarning) {
    warnings.push(exhaustiveWarning);
    diagnostics.push(warningDiagnostic(exhaustiveWarning, expr.node, "pattern.non-exhaustive"));
  }
  return result;
}

function returnedConstructorPayload(
  arm: Extract<Expr, { kind: "Match" }>["arms"][number],
  input: Ty,
) {
  const pattern = arm.pattern;
  const body = resultExpr(arm.body);
  const inputType = prune(input);
  if (
    inputType.tag !== "named" || pattern.kind !== "PCtor" ||
    arm.body.kind === "Block" && arm.body.items.length > 0 ||
    body.kind !== "Var" ||
    !pattern.args.some((argument) => argument.kind === "PVar" && argument.name === body.name) ||
    !pattern.node || !arm.body.node
  ) return undefined;
  return {
    containerId: inputType.id,
    payload: {
      message: "returned constructor payload",
      node: pattern.node,
      span: { ...pattern.node.span, end: arm.body.node.span.end },
    },
  };
}

function isEmptyBlock(expr: Expr): expr is Extract<Expr, { kind: "Block" }> {
  return expr.kind === "Block" && expr.items.length === 0 && expr.result.kind === "Void" &&
    expr.result.implicitStatement === undefined;
}

export function snapshotType(
  type: Ty,
  variables = new Map<number, Ty>(),
  snapshots = new Map<Ty, Ty>(),
): Ty {
  const resolved = prune(type);
  // Deferred FFI constraints can point back to their result through an argument.
  // Reserve each node before descending, preserving sharing and terminating cycles.
  const previous = snapshots.get(resolved);
  if (previous) return previous;
  const snapshot = { tag: resolved.tag } as Ty;
  snapshots.set(resolved, snapshot);
  const copy = (): Ty => {
    switch (resolved.tag) {
      case "var": {
        const existing = variables.get(resolved.id);
        if (existing) return existing;
        const variable: Ty = { tag: "var", id: resolved.id, name: resolved.name };
        variables.set(resolved.id, variable);
        variable.projectionFields = resolved.projectionFields?.map((field) => ({
          ...field,
          type: snapshotType(field.type, variables, snapshots),
        }));
        return variable;
      }
      case "prim":
        return resolved;
      case "ffi":
        return {
          ...resolved,
          receiver: resolved.receiver
            ? snapshotType(resolved.receiver, variables, snapshots)
            : undefined,
          args: resolved.args.map((arg) => snapshotType(arg, variables, snapshots)),
          instance: resolved.instance
            ? snapshotType(resolved.instance, variables, snapshots)
            : undefined,
          constraints: resolved.constraints?.map((item) =>
            snapshotType(item, variables, snapshots)
          ),
        };
      case "fn":
        return {
          tag: "fn",
          params: resolved.params.map((param) => snapshotType(param, variables, snapshots)),
          result: snapshotType(resolved.result, variables, snapshots),
        };
      case "tuple":
        return {
          tag: "tuple",
          items: resolved.items.map((item) => snapshotType(item, variables, snapshots)),
        };
      case "struct":
        return {
          tag: "struct",
          fields: resolved.fields.map((field) => ({
            name: field.name,
            type: snapshotType(field.type, variables, snapshots),
          })),
        };
      case "named":
        return {
          ...resolved,
          args: resolved.args.map((arg) => snapshotType(arg, variables, snapshots)),
          ...(resolved.ffiPolicy
            ? { ffiPolicy: snapshotType(resolved.ffiPolicy, variables, snapshots) }
            : {}),
          recordFields: resolved.recordFields?.map((field) => ({
            name: field.name,
            type: snapshotType(field.type, variables, snapshots),
          })),
        };
    }
  };
  Object.assign(snapshot, copy());
  return snapshot;
}

export function inferBlock(
  expr: Extract<Expr, { kind: "Block" }>,
  context: InferContext,
): Ty {
  const { env, typeEnv } = context;
  // Most blocks declare no types and only read their surroundings'. Only those that do need a copy.
  const declaresTypes = expr.items.some((item) => isDecl(item) && item.kind !== "LetDecl");
  const local = new Map(env);
  const localTypes = declaresTypes ? cloneTypeEnv(typeEnv) : typeEnv;
  const outerTypeIds = declaresTypes ? knownTypeIds(typeEnv) : undefined;
  const localContext = deriveInferContext(context, {
    env: local,
    typeEnv: localTypes,
  });
  let knownIds: Set<number> | undefined;
  const localTypeIds = () =>
    declaresTypes ? knownTypeIds(localTypes) : knownIds ??= knownTypeIds(typeEnv);
  const sequence: Ty[] = [];
  const sequenceNodes: Expr[] = [];
  const predeclaredGroups = new Set<number>();
  expr.items.forEach((s) => {
    if (!isDecl(s)) {
      sequence.push(inferExpr(s, localContext));
      sequenceNodes.push(s);
      return;
    }
    if (
      s.kind === "TypeDecl" && s.mutualGroup !== undefined &&
      !predeclaredGroups.has(s.mutualGroup)
    ) {
      const group = expr.items.filter((
        candidate,
      ): candidate is Extract<Decl, { kind: "TypeDecl" }> =>
        isDecl(candidate) && candidate.kind === "TypeDecl" &&
        candidate.mutualGroup === s.mutualGroup
      );
      predeclareTypeGroup(group, localContext);
      predeclaredGroups.add(s.mutualGroup);
    }
    inferDecl(s, localContext, new Map(), new Map(), localTypeIds(), false);
    if (s.kind === "LetDecl") {
      for (const binding of s.bindings) {
        const type = context.types.get(binding.value);
        if (type) {
          sequence.push(type);
          sequenceNodes.push(binding.value);
        }
      }
    }
  });
  const result = inferExpr(
    expr.result,
    localContext,
  );
  if (outerTypeIds && mentionsLocalType(result, outerTypeIds)) {
    throw new Error("local type escapes scope");
  }
  if (!sequence.length) return result;
  const grouped = sequenceType(sequence, result);
  // A clean sequence changes nothing about its members.
  if (grouped === result) return result;
  sequenceNodes.forEach((node, index) => {
    context.types.set(node, sequenceView(grouped, sequence[index]));
  });
  context.types.set(expr.result, grouped);
  return grouped;
}

export function inferBinary(
  expr: Extract<Expr, { kind: "Binary" }>,
  context: InferContext,
): Ty {
  const { typeEnv, adts, facts, provenance } = context;
  const result = fresh();
  const op: Scheme | undefined = context.operators.get(expr.op);
  if (!op) throw new Error(`unknown operator ${expr.op}`);
  const operatorType = instantiate(op);
  const operatorFn = prune(operatorType);
  if (operatorFn.tag === "fn" && operatorFn.params.length === 1) {
    const operands = prune(operatorFn.params[0]);
    if (operands.tag === "tuple" && operands.items.length === 2) {
      recordExpectedExprType(facts, expr.left, operands.items[0]);
      recordExpectedExprType(facts, expr.right, operands.items[1]);
    }
  }
  const left = inferExpr(expr.left, context);
  const right = inferExpr(expr.right, context);
  recordConsumedFfiUse(facts, left, {
    kind: "operator",
    message:
      "cannot use unresolved JS FFI result as an operator operand before FFI reflection resolves the member access",
  });
  recordConsumedFfiUse(facts, right, {
    kind: "operator",
    message:
      "cannot use unresolved JS FFI result as an operator operand before FFI reflection resolves the member access",
  });
  rejectEscapedUnresolvedFfi(expr.left, left, typeEnv);
  rejectEscapedUnresolvedFfi(expr.right, right, typeEnv);
  // Lifting gives meaning to an operation SML would reject, such as `Ok(2) + 3`. Equality is
  // never lifted: `Ok(1) == Ok(1)` is ordinary equality, `true`, as in SML, and `Ok(2) == 2` is
  // a type error rather than a Result.
  const equality = expr.op === "==" || expr.op === "!=";
  const leftCarrier = equality ? undefined : peelCarrier(left, typeEnv);
  const rightCarrier = equality ? undefined : peelCarrier(right, typeEnv);
  const leftOperand = leftCarrier?.payload ?? left;
  const rightOperand = rightCarrier?.payload ?? right;
  const dialectResult = context.dialect.inferBinary?.(
    expr,
    leftOperand,
    rightOperand,
    context,
  );
  if (dialectResult) {
    return wrapBinaryCarrierResult(
      expr,
      dialectResult,
      leftCarrier,
      rightCarrier,
      typeEnv,
      facts,
      provenance,
    );
  }
  if (expr.op === "++") {
    rejectUnresolvedFfiResultOperand(expr.left, left, typeEnv);
    rejectUnresolvedFfiResultOperand(expr.right, right, typeEnv);
  }
  const actual = fn([tuple([leftOperand, rightOperand])], result);
  constrainAt(
    operatorType,
    actual,
    expr,
    undefined,
    [],
    provenance,
    {
      message: `operator ${expr.op}: ${quoteType(operatorType)}`,
      node: expr.node,
      span: expr.node?.span,
      primary: true,
    },
    {
      premise: {
        rule: "InferBinary.OperatorOperands",
        role: "operator operands match operator type",
        subject: `operator ${expr.op}`,
        leftRole: "operator",
        rightRole: "operands",
      },
      primarySource: "right",
      sources: {
        left: {
          origin: {
            message: `operator ${expr.op}: ${quoteType(operatorType)}`,
            node: expr.node,
            span: expr.node?.span,
          },
        },
        right: fnSource(
          [
            tupleSource([
              sourceForTypedExpr(expr.left, left, provenance, "left operand"),
              sourceForTypedExpr(expr.right, right, provenance, "right operand"),
            ]),
          ],
          sourceForExpr(expr, "operator result"),
        ),
      },
      context: (path) => binaryContext(expr.op, path),
    },
  );
  if (expr.op === "==" || expr.op === "!=") assertEqualityType(leftOperand, typeEnv, adts);
  return wrapBinaryCarrierResult(
    expr,
    result,
    leftCarrier,
    rightCarrier,
    typeEnv,
    facts,
    provenance,
  );
}

function wrapBinaryCarrierResult(
  expr: Extract<Expr, { kind: "Binary" }>,
  result: Ty,
  leftCarrier: CarrierPeel | undefined,
  rightCarrier: CarrierPeel | undefined,
  typeEnv: TypeEnv,
  facts: TypeFacts,
  provenance: TypeProvenance,
): Ty {
  if (!leftCarrier && !rightCarrier) return result;
  if (leftCarrier && rightCarrier) {
    if (leftCarrier.info.id !== rightCarrier.info.id) {
      throw diagnosticError(
        new Error(
          `operator ${expr.op} mixes carriers ${leftCarrier.info.name} and ${rightCarrier.info.name}; a lifted operator peels one carrier, so unwrap the outer one first`,
        ),
        expr.node,
      );
    }
    constrainCarrierContext(expr, leftCarrier, rightCarrier, provenance);
  }
  const carrier = leftCarrier ?? rightCarrier;
  if (!carrier) return result;
  if (carrier.registration.payloadIndex === undefined) {
    // A monomorphic carrier has no payload argument to replace, so the operator
    // has to answer in the payload type the carrier declared.
    constrainAt(
      result,
      carrier.registration.payloadType!,
      expr,
      undefined,
      [],
      provenance,
      {
        message: `${carrier.info.name} carrier payload`,
        node: expr.node,
        span: expr.node?.span,
        primary: true,
      },
      {
        premise: {
          rule: "InferBinary.CarrierPayload",
          role: `operator answers in ${carrier.info.name}'s payload type`,
          subject: `operator ${expr.op}`,
          leftRole: "operator result",
          rightRole: "carrier payload",
        },
        sources: {
          right: {
            origin: {
              message: `${carrier.info.name} carries ${
                quoteType(carrier.registration.payloadType!)
              }`,
            },
          },
        },
      },
    );
  }
  recordPrimitiveCarrierFact(facts, {
    carrier: carrier.info.name,
    occurrence: expr,
    error: carrierContext(carrier)[0] ?? result,
    operands: [leftCarrier ? "wrapped" : "pure", rightCarrier ? "wrapped" : "pure"],
    payloadResult: result,
  });
  return rewrapCarrier(carrier, result);
}

/** Unify every carrier argument that is not the payload, such as `Result`'s error. */
function constrainCarrierContext(
  expr: Expr,
  left: CarrierPeel,
  right: CarrierPeel,
  provenance: TypeProvenance,
): void {
  const leftContext = carrierContext(left);
  const rightContext = carrierContext(right);
  leftContext.forEach((item, index) => {
    const other = rightContext[index];
    if (!other) return;
    constrainAt(
      item,
      other,
      expr,
      undefined,
      [],
      provenance,
      {
        message: `${left.info.name} operator carrier argument`,
        node: expr.node,
        span: expr.node?.span,
      },
      {
        premise: {
          rule: "InferBinary.CarrierArgument",
          role: `${left.info.name} operator operands agree outside the payload`,
          subject: `operator ${(expr as Extract<Expr, { kind: "Binary" }>).op}`,
          leftRole: "left argument",
          rightRole: "right argument",
        },
      },
    );
  });
}

function binaryContext(
  operator: string,
  path: import("../type_diff.ts").DiffPath,
): string | undefined {
  const param = path[0];
  if (!param || param.kind !== "fn-param" || param.index !== 0) return `operator ${operator}`;
  const item = path[1];
  if (!item || item.kind !== "tuple-item") return `operator ${operator}`;
  return item.index === 0
    ? `operator ${operator} left operand`
    : `operator ${operator} right operand`;
}

function rejectEscapedUnresolvedFfi(expr: Expr, type: Ty, typeEnv: TypeEnv) {
  if (expr.kind !== "FfiGet" && expr.kind !== "FfiCall") return;
  if (!isResultType(type, typeEnv)) return;
  const kind = expr.kind === "FfiGet" ? "property" : "method";
  throw diagnosticError(
    new Error(
      `cannot infer JS FFI ${kind} ${
        expr.path.join(".")
      } for unconstrained receiver; unresolved JS FFI access is not a generic value`,
    ),
    expr.node,
  );
}

function rejectUnresolvedFfiResultOperand(expr: Expr, type: Ty, typeEnv: TypeEnv) {
  const value = resultValueType(type, typeEnv);
  if (!value || !containsTypeVar(value)) return;
  throw diagnosticError(
    new Error(
      "cannot use unresolved JS FFI result as a String; unresolved JS FFI access is not a generic value",
    ),
    expr.node,
  );
}

function isResultType(type: Ty, typeEnv: TypeEnv): boolean {
  return !!resultParts(type, typeEnv);
}

function resultValueType(type: Ty, typeEnv: TypeEnv): Ty | undefined {
  return resultParts(type, typeEnv)?.value;
}

function resultParts(type: Ty, typeEnv: TypeEnv): { value: Ty; error: Ty } | undefined {
  const resolved = prune(type);
  const result = typeInfoByName(typeEnv, "Result");
  if (!result || resolved.tag !== "named" || resolved.id !== result.id) return undefined;
  return { value: resolved.args[0], error: resolved.args[1] };
}

function containsTypeVar(type: Ty): boolean {
  const resolved = prune(type);
  if (resolved.tag === "var") return true;
  if (resolved.tag === "fn") {
    return resolved.params.some(containsTypeVar) || containsTypeVar(resolved.result);
  }
  if (resolved.tag === "tuple") return resolved.items.some(containsTypeVar);
  if (resolved.tag === "named") return resolved.args.some(containsTypeVar);
  return false;
}

export function inferParam(
  param: Param,
  env: Env,
  typeEnv: TypeEnv,
  strEnv: import("./environment.ts").StrEnv,
  adts: Map<number, TypeDeclInfo>,
  binders: Set<string>,
  facts: TypeFacts,
  provenance: TypeProvenance,
  /** A nominal record annotation, which a record pattern needs to select its type. */
  recordAnnotation?: Ty,
): Ty {
  const expected = param.pattern.kind === "PRecord" && recordAnnotation
    ? recordAnnotation
    : fresh();
  return inferPattern(
    param.pattern,
    expected,
    env,
    typeEnv,
    strEnv,
    adts,
    binders,
    facts,
    provenance,
  );
}

export function inferPipe(
  expr: Extract<Expr, { kind: "Pipe" }>,
  context: InferContext,
): Ty {
  const invocation = pipeInvocationPlan(expr);
  return inferDomainInvocation(invocation, context) ?? inferApplication(invocation, context);
}
