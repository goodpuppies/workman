import type { Expr, Param, Pattern } from "../ast.ts";
import { diagnosticError, FrontendDiagnosticError } from "../diagnostic_model.ts";
import {
  type ClaimId,
  createDiagnosticWriter,
  type Failure,
  premiseContext,
  sourceAnchor,
  type TypeSnapshotId,
} from "../diagnostic_writer.ts";
import type { AstNode, SourceSpan } from "../source.ts";
import { type DiffPath, type DiffPathSegment, TypeMismatchError } from "../type_diff.ts";
import { JsBoundaryError, prune, type Scheme, show, type Ty, type UnifyBind } from "../types.ts";
import { isDecl, resultExpr } from "./ast_utils.ts";
import { pipeInvocationPlan } from "../pipe_elaboration.ts";
import { constrain } from "./shared.ts";

export type TypeProvenance = Map<number, TypeProvenanceEntry>;

export type TypeProvenanceEntry = {
  origins: EvidenceOrigin[];
  commitment?: TypeCommitment;
};

export type TypeCommitment = {
  type: Ty;
  origin?: ConstraintOrigin;
  source?: TypeSource;
};

export type ConstraintOrigin = {
  message: string;
  node?: AstNode;
  span?: SourceSpan;
  note?: string;
  derivedFrom?: ConstraintOrigin[];
  filePath?: string;
  source?: string;
};

export type EvidenceOrigin = ConstraintOrigin & {
  signature?: { name: string; type: Ty };
  primary?: boolean;
  expectedCallTupleShape?: number;
  actualCallTupleShape?: number;
  callDepth?: number;
};

export type TypeSource = {
  origin?: ConstraintOrigin;
  /** The equality that introduced a deferred FFI constraint through an infix expression. */
  infix?: { operator: string; origin: ConstraintOrigin };
  /** Authored application that produces this value, including its concrete components. */
  applicationOrigin?: ConstraintOrigin;
  definition?: ConstraintOrigin;
  notes?: ConstraintOrigin[];
  type?: Ty;
  provenance?: TypeProvenance;
  fnParams?: TypeSource[];
  fnResult?: TypeSource;
  tupleItems?: TypeSource[];
  namedArgs?: TypeSource[];
  derivedFrom?: TypeSource[];
  related?: TypeSource[];
  document?: { filePath: string; source: string };
  /** Definition shape paired with this use's fresh type variables, rather than shared generics. */
  instantiatedFrom?: TypeSource;
  payloadReturn?: {
    containerId: number;
    payload: ConstraintOrigin;
    wrapped?: ConstraintOrigin;
  };
};

const expressionSources = new WeakMap<Expr, TypeSource>();
const schemeSources = new WeakMap<Scheme, TypeSource>();
const ffiConstraintSources = new WeakMap<Ty, Map<Ty, TypeSource>>();
const ffiInfixUses = new WeakMap<Ty, NonNullable<TypeSource["infix"]>[]>();

/** The value expression that established a binding's type, including hidden projection receivers. */
export function sourceForScheme(scheme: Scheme): TypeSource | undefined {
  return schemeSources.get(scheme);
}

export function sourceForFfiConstraint(
  placeholder: Ty,
  required: Ty,
  occurrence?: AstNode,
): TypeSource | undefined {
  const source = ffiConstraintSources.get(placeholder)?.get(required);
  if (source?.infix || !occurrence) return source;
  // A shared operator variable can bind to the placeholder before a later call
  // supplies its concrete type. Keep the outermost linked infix expression, rather
  // than blaming the subexpression whose type reflection happened to discover last.
  const infix = [...(ffiInfixUses.get(placeholder) ?? [])].reverse().filter((use) => {
    const span = use.origin.span;
    return span && span.start <= occurrence.span.start && span.end >= occurrence.span.end;
  }).sort((a, b) =>
    (b.origin.span!.end - b.origin.span!.start) - (a.origin.span!.end - a.origin.span!.start)
  )[0];
  return infix ? { ...source, infix } : source;
}

export function rememberSchemeSourceDocument(
  scheme: Scheme,
  filePath: string,
  source: string,
): void {
  const seen = new Set<Ty>();
  const stampFields = (type: Ty): void => {
    if (seen.has(type)) return;
    seen.add(type);
    if (type.tag === "var") {
      for (const field of type.projectionFields ?? []) {
        field.document ??= { filePath, source };
        stampFields(field.type);
      }
      if (type.instance) stampFields(type.instance);
    } else if (type.tag === "fn") {
      type.params.forEach(stampFields);
      stampFields(type.result);
    } else if (type.tag === "tuple") type.items.forEach(stampFields);
    else if (type.tag === "named") type.args.forEach(stampFields);
    else if (type.tag === "struct") type.fields.forEach((field) => stampFields(field.type));
  };
  stampFields(scheme.type);
  const existing = schemeSources.get(scheme);
  if (!existing) return;
  // Derived origins carry spans from this unit too, so stamp the whole chain: an unstamped
  // derived origin later renders its span against the importing file's source.
  const stamp = (origin: ConstraintOrigin) => originWithDocument(origin, { filePath, source });
  schemeSources.set(
    scheme,
    mapSourceOrigins(existing, stamp, new WeakMap(), { filePath, source }),
  );
}

export function inheritSchemeSource(source: Scheme, target: Scheme): void {
  const existing = schemeSources.get(source);
  if (existing) schemeSources.set(target, existing);
}

function mapSourceOrigins(
  source: TypeSource,
  map: (origin: ConstraintOrigin) => ConstraintOrigin,
  seen = new WeakMap<TypeSource, TypeSource>(),
  document = source.document,
): TypeSource {
  // A re-export's document must not replace the document of its original definition.
  document = source.document ?? document;
  const previous = seen.get(source);
  if (previous) return previous;
  const mapped: TypeSource = {};
  seen.set(source, mapped);
  Object.assign(mapped, source, {
    document,
    origin: source.origin ? map(source.origin) : undefined,
    infix: source.infix ? { ...source.infix, origin: map(source.infix.origin) } : undefined,
    applicationOrigin: source.applicationOrigin ? map(source.applicationOrigin) : undefined,
    definition: source.definition ? map(source.definition) : undefined,
    notes: source.notes?.map(map),
    fnParams: source.fnParams?.map((item) => mapSourceOrigins(item, map, seen, document)),
    fnResult: source.fnResult ? mapSourceOrigins(source.fnResult, map, seen, document) : undefined,
    tupleItems: source.tupleItems?.map((item) => mapSourceOrigins(item, map, seen, document)),
    namedArgs: source.namedArgs?.map((item) => mapSourceOrigins(item, map, seen, document)),
    derivedFrom: source.derivedFrom?.map((item) => mapSourceOrigins(item, map, seen, document)),
    related: source.related?.map((item) => mapSourceOrigins(item, map, seen, document)),
    instantiatedFrom: source.instantiatedFrom
      ? mapSourceOrigins(source.instantiatedFrom, map, seen, document)
      : undefined,
    payloadReturn: source.payloadReturn && {
      ...source.payloadReturn,
      payload: map(source.payloadReturn.payload),
      wrapped: source.payloadReturn.wrapped ? map(source.payloadReturn.wrapped) : undefined,
    },
  });
  return mapped;
}

export type ConstrainAtOptions = {
  sources?: { left?: TypeSource; right?: TypeSource };
  primarySource?: "left" | "right" | "expression";
  context?: (path: DiffPath) => string | undefined;
  premise?: {
    code?: string;
    rule: string;
    role: string;
    subject?: string;
    leftRole?: string;
    rightRole?: string;
  };
};

export function constrainAt(
  left: Ty,
  right: Ty,
  expr: Expr | Param | Pattern | undefined,
  message?: () => string,
  origins: EvidenceOrigin[] = [],
  provenance?: TypeProvenance,
  reason?: EvidenceOrigin,
  options: ConstrainAtOptions = {},
) {
  const infix = expr && "kind" in expr && expr.kind === "Binary" &&
      options.premise?.rule === "InferBinary.OperatorOperands"
    ? {
      operator: expr.op,
      origin: { message: `operator ${expr.op}`, node: expr.node, span: expr.node?.span },
    }
    : undefined;
  // The trace below is only ever read by a failure, so nothing is built for a constraint that holds.
  const bindings: ConstraintBinding[] = [];
  const provenanceBind = provenance && reason
    ? rememberProvenance(provenance, reason, options.sources)
    : undefined;
  try {
    constrain(
      left,
      right,
      (variable, target, path, targetSide) => {
        bindings.push({ variable, target, path });
        const resolved = infix && prune(target);
        if (infix && resolved?.tag === "ffi") {
          const uses = ffiInfixUses.get(resolved) ?? [];
          uses.push(infix);
          ffiInfixUses.set(resolved, uses);
        }
        provenanceBind?.(variable, target, path, targetSide);
      },
      (placeholder, target, path, targetSide, unprunedTarget) => {
        const sources = ffiConstraintSources.get(placeholder) ?? new Map<Ty, TypeSource>();
        const source = options.sources?.[targetSide];
        const origin = sourceAt(source, path) ?? reason;
        const committed = provenance && commitmentOriginForType(unprunedTarget, provenance);
        sources.set(target, {
          ...sourceAtPath(source, path),
          origin: committed && origin
            ? { ...origin, derivedFrom: [...(origin.derivedFrom ?? []), committed] }
            : origin ?? committed,
          type: target,
          provenance,
          ...(infix ? { infix } : {}),
        });
        ffiConstraintSources.set(placeholder, sources);
      },
    );
  } catch (error) {
    if (error instanceof TypeMismatchError) {
      throw constraintFailure(
        error,
        bindings,
        left,
        right,
        expr,
        origins,
        provenance,
        reason,
        options,
      );
    }
    throw diagnosticError(
      message && !(error instanceof JsBoundaryError) ? new Error(message()) : error,
      selectPrimaryCallsite(origins, reason)?.node ?? expr?.node,
      undefined,
    );
  }
}

type ConstraintBinding = { variable: Ty; target: Ty; path: DiffPath };

/**
 * Rewind what the failed constraint bound, so the trace shows the types as they were introduced, then
 * replay each binding in order to record it. This reaches the same state the failure left.
 */
function constraintFailure(
  error: TypeMismatchError,
  bindings: readonly ConstraintBinding[],
  left: Ty,
  right: Ty,
  expr: Expr | Param | Pattern | undefined,
  origins: EvidenceOrigin[],
  provenance: TypeProvenance | undefined,
  reason: EvidenceOrigin | undefined,
  options: ConstrainAtOptions,
): FrontendDiagnosticError {
  const instances = bindings.map(({ variable }) => (variable as { instance?: Ty }).instance);
  for (const { variable } of bindings) (variable as { instance?: Ty }).instance = undefined;
  const writer = createDiagnosticWriter();
  const primary = selectPrimaryCallsite(origins, reason);
  const ruleSubject = primary?.message ?? reason?.message ?? "type constraint";
  const constraintId = writer.nextId("c");
  const leftAtIntroduction = writer.snapshotType(left);
  const rightAtIntroduction = writer.snapshotType(right);
  const premise = options.premise;
  const leftClaims = claimsForSource(
    writer,
    options.sources?.left,
    premise?.leftRole ?? "left",
    leftAtIntroduction,
  );
  const rightClaims = claimsForSource(
    writer,
    options.sources?.right,
    premise?.rightRole ?? "right",
    rightAtIntroduction,
  );
  const context = premiseContext(
    premise?.rule ?? "Infer.Constraint.Equal",
    premise?.role ?? ruleSubject,
    premise?.subject ?? ruleSubject,
    primary?.node ?? reason?.node ?? expr?.node,
    { frame: writer.nextId("f"), premise: writer.nextId("p") },
    [
      {
        term: "left",
        role: premise?.leftRole ?? "left",
        snapshot: leftAtIntroduction,
        claim: leftClaims[0],
      },
      {
        term: "right",
        role: premise?.rightRole ?? "right",
        snapshot: rightAtIntroduction,
        claim: rightClaims[0],
      },
    ],
  );
  writer.add({
    kind: "constraint",
    id: constraintId,
    frame: context.frame.id,
    premise: context.premise.id,
    left: leftAtIntroduction,
    right: rightAtIntroduction,
    roles: context.roles,
    origin: context.origin,
  });
  for (const claim of [...leftClaims, ...rightClaims]) {
    if (claim) writer.addEdge({ from: claim, to: constraintId, role: "operand" });
  }
  for (const item of dedupeOrigins([...origins, ...(reason ? [reason] : [])])) {
    const claimId = writer.nextId("cl");
    writer.add({
      kind: "claim",
      id: claimId,
      claim: { kind: "fact", subject: ruleSubject, text: item.message },
      origin: anchorFromOrigin(item),
    });
    writer.addEdge({ from: claimId, to: constraintId, role: "supports" });
    if (item.signature) {
      const signatureId = writer.nextId("cl");
      writer.add({
        kind: "claim",
        id: signatureId,
        claim: {
          kind: "has-type",
          subject: `${item.signature.name} signature`,
          type: writer.snapshotType(item.signature.type),
        },
        origin: anchorFromOrigin(item),
      });
      writer.addEdge({ from: signatureId, to: constraintId, role: "supports" });
    }
  }
  bindings.forEach(({ variable, target, path }, index) => {
    (variable as { instance?: Ty }).instance = instances[index];
    const substitutionId = writer.nextId("s");
    writer.add({
      kind: "substitution",
      id: substitutionId,
      variable: writer.snapshotType(variable),
      target: writer.snapshotType(target),
      constraint: constraintId,
      path,
    });
    writer.addEdge({ from: constraintId, to: substitutionId, role: "produced" });
  });
  const collisionId = writer.nextId("x");
  const commitment = error.boundVariableId === undefined
    ? undefined
    : provenance?.get(error.boundVariableId)?.commitment;
  const attempted = error.attemptedSide === "left" ? error.left : error.right;
  // Only reorder origins when a recorded commitment also reorders the observed types below.
  // An instantiated variable can have an instance without having local provenance.
  const attemptedOrigin = commitment && error.attemptedSide
    ? sourceAt(options.sources?.[error.attemptedSide], error.path)
    : undefined;
  const observedLeft = writer.snapshotType(commitment ? attempted : error.left);
  const observedRight = writer.snapshotType(commitment?.type ?? error.right);
  const useSourcePathOrigins = options.primarySource !== undefined;
  let leftOrigin = attemptedOrigin ??
    (useSourcePathOrigins ? sourceAt(options.sources?.left, error.path) : undefined);
  let rightOrigin = commitmentOriginWithDownstream(commitment, provenance) ??
    (useSourcePathOrigins ? sourceAt(options.sources?.right, error.path) : undefined);
  let primaryOrigin = options.primarySource && options.primarySource !== "expression" &&
      !isInheritedCallsitePrimary(primary, reason)
    ? primaryOriginForSource(options.sources?.[options.primarySource], error.path)
    : undefined;
  const payloadSource = [
    commitment?.source,
    commitment && provenance ? payloadReturnSource(commitment.type, provenance) : undefined,
    options.sources?.left,
    options.sources?.right,
  ]
    .find((source) => source?.payloadReturn?.wrapped);
  const payloadReturn = payloadSource?.payloadReturn;
  if (payloadReturn?.wrapped) {
    const leftType = prune(commitment ? attempted : error.left);
    const rightType = prune(commitment?.type ?? error.right);
    const leftWrapped = leftType.tag === "named" && leftType.id === payloadReturn.containerId;
    const rightWrapped = rightType.tag === "named" && rightType.id === payloadReturn.containerId;
    if (leftWrapped !== rightWrapped) {
      const payload = {
        ...originWithDocument(payloadReturn.payload, payloadSource?.document),
        note: "Did you accidentally unwrap?",
      };
      const wrapped = originWithDocument(payloadReturn.wrapped, payloadSource?.document);
      leftOrigin = leftWrapped ? wrapped : payload;
      rightOrigin = rightWrapped ? wrapped : payload;
      primaryOrigin = payload;
    }
  }
  const leftClaim = addObservedOriginClaim(writer, leftOrigin, observedLeft);
  const rightClaim = addObservedOriginClaim(writer, rightOrigin, observedRight);
  writer.add({
    kind: "collision",
    id: collisionId,
    constraint: constraintId,
    left: observedLeft,
    right: observedRight,
    path: error.path,
  });
  if (leftClaim) writer.addEdge({ from: leftClaim, to: collisionId, role: "observed" });
  if (rightClaim) writer.addEdge({ from: rightClaim, to: collisionId, role: "observed" });
  writer.addEdge({ from: constraintId, to: collisionId, role: "failed" });
  const failure: Failure = {
    frame: context.frame,
    premise: {
      ...context.premise,
      predicate: {
        kind: "equal",
        left: leftAtIntroduction,
        right: rightAtIntroduction,
        domain: "type",
      },
    },
    violation: {
      kind: "contradicted",
      observed: { left: observedLeft, right: observedRight },
      conflictPath: error.path,
      context: options.context?.(error.path),
      origins: {
        left: leftOrigin?.message,
        right: rightOrigin?.message,
      },
    },
  };
  throw new FrontendDiagnosticError({
    id: writer.nextId("d"),
    code: premise?.code ?? "type.mismatch",
    severity: "error",
    primary: primaryOrigin
      ? anchorFromOrigin(primaryOrigin)
      : anchorFromEvidence(primary, expr?.node),
    failure,
    support: writer.buildSupport([collisionId]),
    repairs: [],
    dependsOn: [],
  });
}

function claimsForSource(
  writer: ReturnType<typeof createDiagnosticWriter>,
  source: TypeSource | undefined,
  fallbackSubject: string,
  fallbackType: TypeSnapshotId,
): ClaimId[] {
  if (!source) return [];
  const claims: ClaimId[] = [];
  const origin = source?.origin;
  if (origin) {
    registerOriginSource(writer, origin);
    const claimId = writer.nextId("cl");
    writer.add({
      kind: "claim",
      id: claimId,
      claim: {
        kind: "has-type",
        subject: origin.message || fallbackSubject,
        type: source.type ? writer.snapshotType(source.type) : fallbackType,
      },
      origin: anchorFromOrigin(origin),
    });
    claims.push(claimId);
  }
  for (const note of source.notes ?? []) {
    registerOriginSource(writer, note);
    writer.add({
      kind: "note",
      id: writer.nextId("n"),
      message: note.message,
      origin: anchorFromOrigin(note),
    });
  }
  source.fnParams?.forEach((param, index) => {
    claims.push(
      ...claimsForSource(writer, param, `${fallbackSubject} parameter ${index + 1}`, fallbackType),
    );
  });
  if (source.fnResult) {
    claims.push(
      ...claimsForSource(writer, source.fnResult, `${fallbackSubject} result`, fallbackType),
    );
  }
  source.tupleItems?.forEach((item, index) => {
    claims.push(
      ...claimsForSource(writer, item, `${fallbackSubject} item ${index + 1}`, fallbackType),
    );
  });
  source.namedArgs?.forEach((arg, index) => {
    claims.push(
      ...claimsForSource(writer, arg, `${fallbackSubject} argument ${index + 1}`, fallbackType),
    );
  });
  for (const related of source.related ?? []) {
    claims.push(...claimsForSource(writer, related, fallbackSubject, fallbackType));
  }
  return claims;
}

function addObservedOriginClaim(
  writer: ReturnType<typeof createDiagnosticWriter>,
  origin: ConstraintOrigin | undefined,
  type: TypeSnapshotId,
): ClaimId | undefined {
  if (!origin) return undefined;
  registerOriginSource(writer, origin);
  const derivedClaims = (origin.derivedFrom ?? [])
    .map((derived) => addObservedOriginClaim(writer, derived, type))
    .filter((claim): claim is ClaimId => !!claim);
  const claimId = writer.nextId("cl");
  writer.add({
    kind: "claim",
    id: claimId,
    claim: { kind: "has-type", subject: origin.message, type },
    origin: anchorFromOrigin(origin),
  });
  if (origin.note) {
    writer.add({
      kind: "note",
      id: writer.nextId("n"),
      message: origin.note,
      origin: anchorFromOrigin(origin),
    });
  }
  for (const derived of derivedClaims) {
    writer.addEdge({ from: derived, to: claimId, role: "derived" });
  }
  return claimId;
}

function selectPrimaryCallsite(
  origins: EvidenceOrigin[],
  reason?: EvidenceOrigin,
): EvidenceOrigin | undefined {
  const all = dedupeOrigins([...origins, ...(reason ? [reason] : [])]);
  const calls = all.filter((item) =>
    item.expectedCallTupleShape !== undefined && item.actualCallTupleShape !== undefined
  );
  if (calls.length > 0) {
    const byDepth = [...calls].sort((a, b) => (a.callDepth ?? 0) - (b.callDepth ?? 0));
    const mismatch = byDepth.find((item) =>
      item.expectedCallTupleShape !== item.actualCallTupleShape
    );
    if (mismatch) return mismatch;
    if (reason?.primary) return reason;
    const targetShape = byDepth[0].actualCallTupleShape!;
    const boundary = byDepth.find((item) => item.actualCallTupleShape !== targetShape);
    if (boundary) return boundary;
  }
  const inheritedPrimary = origins.find((item) => item.primary);
  return reason?.primary ? reason : inheritedPrimary;
}

function isInheritedCallsitePrimary(
  primary: EvidenceOrigin | undefined,
  reason: EvidenceOrigin | undefined,
): boolean {
  return primary !== undefined && primary !== reason &&
    primary.expectedCallTupleShape !== undefined &&
    primary.actualCallTupleShape !== undefined;
}

export function rememberProvenance(
  provenance: TypeProvenance,
  reason: EvidenceOrigin,
  sources?: { left?: TypeSource; right?: TypeSource },
): UnifyBind {
  return (variable, target, path, targetSide) => {
    const current = provenance.get(variable.id) ?? { origins: [] };
    const targetSource = sources?.[targetSide];
    const source = sourceAtPath(targetSource, path);
    const origin = sourceAt(targetSource, path) ?? originAsConstraint(reason);
    provenance.set(variable.id, {
      // Readers dedupe (`provenanceForType`), which keeps the first of each just as this would.
      origins: [...current.origins, reason],
      commitment: { type: target, origin, source },
    });
  };
}

export function provenanceFor(
  expr: Expr,
  types: Map<Expr, Ty>,
  provenance: TypeProvenance,
): EvidenceOrigin[] {
  const type = types.get(expr);
  return type ? provenanceForType(type, provenance) : [];
}

export function provenanceForType(
  type: Ty,
  provenance: TypeProvenance,
): EvidenceOrigin[] {
  const origins: EvidenceOrigin[] = [];
  collectProvenance(type, provenance, new Set(), origins);
  return dedupeOrigins(origins);
}

export function dedupeOrigins(
  items: EvidenceOrigin[],
): EvidenceOrigin[] {
  // Most constraints have only their own origin; no keys or set are needed.
  if (items.length < 2) return items.slice();
  const seen = new Set<string>();
  return items.filter((item) => {
    const span = item.span;
    const key = `${item.filePath ?? ""}:${item.message}:${span?.start ?? -1}:${span?.end ?? -1}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function recursiveResultEvidence(
  name: string,
  expr: Expr,
  resultType: Ty,
  types: Map<Expr, Ty>,
): { expr: Expr; origin: EvidenceOrigin }[] {
  const target = show(resultType);
  const evidence: { expr: Expr; origin: EvidenceOrigin }[] = [];
  const visit = (node: Expr) => {
    if (
      node.kind === "Call" && node.callee.kind === "Var" && node.callee.name === name &&
      types.has(node) && show(types.get(node)!) === target
    ) {
      evidence.push({
        expr: node,
        origin: {
          message: `occurrence: ${target}`,
          node: node.node,
          span: node.node?.span,
        },
      });
    }
    visitChildren(node, visit);
  };
  visit(expr);
  return evidence;
}

export function expressionTypeEvidence(
  expr: Expr,
  type: Ty,
  types: Map<Expr, Ty>,
): EvidenceOrigin[] {
  const target = show(type);
  const evidence: EvidenceOrigin[] = [];
  const visit = (node: Expr) => {
    if (node.kind === "Binary" && types.has(node) && show(types.get(node)!) === target) {
      evidence.push({
        message: `operator ${node.op}: ${target}`,
        node: node.node,
        span: node.node?.span,
      });
    }
    visitChildren(node, visit);
  };
  visit(expr);
  return dedupeOrigins(evidence);
}

/** Appends the origins inside `type`, in order, repeats included. `provenanceForType` dedupes once. */
function collectProvenance(
  type: Ty,
  provenance: TypeProvenance,
  seen: Set<number>,
  out: EvidenceOrigin[],
): void {
  if (type.tag === "view") {
    collectProvenance(type.value, provenance, seen, out);
  } else if (type.tag === "var") {
    if (seen.has(type.id)) return;
    seen.add(type.id);
    const local = provenance.get(type.id)?.origins;
    if (local) out.push(...local);
    if (type.instance) collectProvenance(type.instance, provenance, seen, out);
  } else if (type.tag === "fn") {
    for (const param of type.params) collectProvenance(param, provenance, seen, out);
    collectProvenance(type.result, provenance, seen, out);
  } else if (type.tag === "tuple") {
    for (const item of type.items) collectProvenance(item, provenance, seen, out);
  } else if (type.tag === "struct") {
    for (const field of type.fields) collectProvenance(field.type, provenance, seen, out);
  } else if (type.tag === "named") {
    for (const arg of type.args) collectProvenance(arg, provenance, seen, out);
  }
}

export function sourceForExpr(expr: Expr, message = "expression"): TypeSource {
  const implicitStatement = expr.kind === "Void" ? expr.implicitStatement : undefined;
  const implicitTerminatorSpan = expr.kind === "Void" ? expr.implicitTerminatorSpan : undefined;
  const origin = {
    message,
    node: implicitStatement?.node ?? expr.node,
    span: implicitTerminatorSpan ?? implicitStatement?.node?.span ?? expr.node?.span,
  };
  const notes = implicitStatement
    ? [{
      message: "this trailing `;` makes the block result Void",
      node: implicitStatement.node,
      span: implicitTerminatorSpan ?? implicitStatement.node?.span,
    }]
    : undefined;
  if (expr.kind === "Void") return { origin, notes };
  if (expr.kind !== "Lambda") return { origin };
  const body = resultExpr(expr.body);
  const params = expr.params.map((param) => patternSource(param.pattern));
  return {
    origin,
    notes,
    fnParams: params.length === 0 ? [] : [params.length === 1 ? params[0] : tupleSource(params)],
    fnResult: sourceForExpr(body, "callback result"),
  };
}

export function sourceForTypedExpr(
  expr: Expr,
  type: Ty,
  provenance: TypeProvenance,
  message = "expression",
): TypeSource {
  const inferred = expressionSources.get(expr);
  if (inferred) {
    return {
      ...inferred,
      origin: sourceForExpr(expr, message).origin,
      type,
      provenance,
      derivedFrom: [inferred, ...(inferred.derivedFrom ?? [])],
    };
  }
  return {
    ...sourceForExpr(expr, message),
    type,
    provenance,
  };
}

export function rememberVariableSource(
  expr: Extract<Expr, { kind: "Var" }>,
  type: Ty,
  scheme: Scheme,
  provenance: TypeProvenance,
): void {
  const definition = schemeSources.get(scheme);
  const name = expr.sourceName ?? expr.name;
  const resolved = expr.sourceName ? prune(type) : undefined;
  // Instantiating a monomorphic parameter can flatten its bound variable to a
  // concrete type. Its original scheme still carries the earlier constraint.
  const committed = definition ? undefined : commitmentOriginForType(scheme.type, provenance);
  expressionSources.set(expr, {
    ...(definition ?? sourceForExpr(expr, name)),
    origin: sourceForExpr(expr, name).origin,
    type,
    provenance,
    derivedFrom: definition ? [definition] : committed ? [{ origin: committed }] : undefined,
    instantiatedFrom: definition,
    // Reflected helper parameters have no authored declaration. Attribute their
    // requirements to the member the user called, rather than its generated import.
    ...(resolved?.tag === "fn"
      ? {
        fnParams: resolved.params.map((parameter) => ({
          origin: sourceForExpr(expr, `${name} parameter`).origin,
          type: parameter,
        })),
      }
      : {}),
    // The variable occurrence belongs to the caller; only definition children retain its unit.
    document: undefined,
  });
}

export function rememberSchemeDeclarationSource(scheme: Scheme, origin: ConstraintOrigin): void {
  schemeSources.set(scheme, { origin, type: scheme.type });
}

export function rememberPatternBindingSource(
  scheme: Scheme,
  pattern: Extract<Pattern, { kind: "PVar" }>,
  source: TypeSource | undefined,
  provenance: TypeProvenance | undefined,
): void {
  if (!source) return;
  schemeSources.set(scheme, {
    ...source,
    origin: {
      message: `pattern ${pattern.name}`,
      node: pattern.node,
      span: pattern.node?.span,
    },
    type: scheme.type,
    provenance,
    derivedFrom: [source],
    // The binder belongs to this unit; the matched value keeps its own document.
    document: undefined,
  });
}

export function rememberSchemeSource(
  scheme: Scheme,
  value: Expr,
  type: Ty,
  provenance: TypeProvenance,
): void {
  const inferred = expressionSources.get(value) ?? sourceForTypedExpr(
    value,
    type,
    provenance,
    "binding value",
  );
  schemeSources.set(scheme, {
    ...inferred,
    definition: scheme.node?.span
      ? { message: "function definition", node: scheme.node, span: scheme.node.span }
      : inferred.origin,
    type,
    provenance,
  });
}

export function rememberExpressionSource(
  expr: Expr,
  type: Ty,
  provenance: TypeProvenance,
): void {
  if (expressionSources.has(expr)) return;
  const base: TypeSource = {
    ...sourceForExpr(expr, expressionSourceMessage(expr)),
    type,
    provenance,
  };
  switch (expr.kind) {
    case "Binary": {
      // Arithmetic forwards its operands' type. Keep that evidence when a recursive
      // call uses an intermediate expression to constrain the next invocation.
      const forwardsOperandType = ["+", "-", "*", "/", "%", "div", "mod", "++"].includes(expr.op);
      expressionSources.set(expr, {
        ...base,
        derivedFrom: forwardsOperandType
          ? [expr.left, expr.right].flatMap((operand) => {
            const source = expressionSources.get(operand);
            return source ? [source] : [];
          })
          : undefined,
      });
      return;
    }
    case "Block": {
      const result = expressionSources.get(expr.result);
      expressionSources.set(expr, {
        ...base,
        derivedFrom: result ? [result] : undefined,
      });
      return;
    }
    case "Call": {
      const callee = expressionSources.get(expr.callee);
      const result = concreteCallResultSource(callee);
      expressionSources.set(expr, {
        ...base,
        derivedFrom: result ? [result] : undefined,
      });
      return;
    }
    case "Pipe": {
      const callee = expressionSources.get(pipeInvocationPlan(expr).callee);
      const result = concreteCallResultSource(callee);
      expressionSources.set(expr, {
        ...applicationResultSource(expr, type, provenance, result),
      });
      return;
    }
    case "Match": {
      expressionSources.set(expr, {
        ...base,
        derivedFrom: expr.arms.flatMap((arm) => {
          const result = expressionSources.get(arm.body);
          return result ? [result] : [];
        }),
      });
      return;
    }
    case "Lambda": {
      const resolved = prune(type);
      const parameterType = resolved.tag === "fn" ? resolved.params[0] : undefined;
      const resolvedParameter = parameterType ? prune(parameterType) : undefined;
      const parameterItems = expr.params.length > 1 && resolvedParameter?.tag === "tuple"
        ? resolvedParameter.items
        : parameterType
        ? [parameterType]
        : [];
      const parameterSources = expr.params.map((param, index) =>
        patternSource(param.pattern, parameterItems[index], provenance)
      );
      const body = expressionSources.get(resultExpr(expr.body));
      expressionSources.set(expr, {
        ...base,
        fnParams: parameterSources.length === 0
          ? []
          : [parameterSources.length === 1 ? parameterSources[0] : tupleSource(parameterSources)],
        fnResult: body ?? sourceForExpr(resultExpr(expr.body), "callback result"),
      });
      return;
    }
    default:
      expressionSources.set(expr, base);
  }
}

function expressionSourceMessage(expr: Expr): string {
  switch (expr.kind) {
    case "Void":
      return expr.implicitStatement ? "block result" : "empty block result";
    case "Record":
      return "record literal";
    case "Block":
      return "block result";
    case "Call":
      return expr.callee.kind === "Var" ? `${expr.callee.name} call result` : "call result";
    case "Match":
      return "match result";
    case "Lambda":
      return "function";
    default:
      return "expression";
  }
}

function concreteCallResultSource(callee: TypeSource | undefined): TypeSource | undefined {
  const definitionResult = callee?.fnResult;
  // A generic result variable forwards the caller's type; its body does not establish that
  // concrete type. Keep the call as the origin instead of descending into a generic value.
  if (definitionResult?.type && prune(definitionResult.type).tag === "var") return undefined;
  return sourceAtPath(callee, [{ kind: "fn-result" }]);
}

export function fnSource(params: TypeSource[], result?: TypeSource): TypeSource {
  return { fnParams: params, fnResult: result };
}

export function applicationResultSource(
  expr: Expr,
  type: Ty,
  provenance: TypeProvenance,
  definition?: TypeSource,
): TypeSource {
  const stage = expr.kind === "Pipe" ? pipeInvocationPlan(expr).callee : expr;
  const name = expr.kind === "Pipe" && stage.kind === "Var"
    ? `${stage.name} call result`
    : expressionSourceMessage(expr);
  const origin = sourceForExpr(stage, name).origin;
  const seen = new Set<Ty>();
  const component = (value: Ty, evidence: TypeSource | undefined): TypeSource => {
    const resolved = prune(value);
    const base: TypeSource = {
      type: value,
      provenance,
      derivedFrom: evidence ? [evidence] : undefined,
    };
    // A generic component forwards a caller's type. A later annotation must not
    // retroactively make the operation appear to introduce that concrete type.
    if (resolved.tag === "var" || seen.has(resolved)) return base;
    seen.add(resolved);
    const child = (type: Ty, segment: DiffPathSegment) =>
      component(type, sourceAtPath(evidence, [segment]));
    const result: TypeSource = {
      ...base,
      origin,
      applicationOrigin: origin,
      namedArgs: resolved.tag === "named"
        ? resolved.args.map((arg, index) =>
          child(arg, { kind: "named-arg", index, typeName: resolved.name })
        )
        : undefined,
      tupleItems: resolved.tag === "tuple"
        ? resolved.items.map((item, index) => child(item, { kind: "tuple-item", index }))
        : undefined,
    };
    seen.delete(resolved);
    return result;
  };
  return { ...component(type, definition), origin };
}

export function tupleSource(items: TypeSource[]): TypeSource {
  return { tupleItems: items };
}

function typedSource(
  origin: ConstraintOrigin,
  type: Ty | undefined,
  provenance: TypeProvenance,
): TypeSource {
  if (!type) return { origin };
  const commitment = commitmentOriginForType(type, provenance) ??
    provenanceForType(type, provenance).at(-1);
  return {
    origin,
    type,
    provenance,
    derivedFrom: commitment ? [{ origin: commitment, type, provenance }] : undefined,
  };
}

function patternSource(
  pattern: Pattern,
  type?: Ty,
  provenance?: TypeProvenance,
): TypeSource {
  const origin: ConstraintOrigin = {
    message: pattern.kind === "PVar" ? `parameter ${pattern.name}` : "lambda parameter",
    node: pattern.node,
    span: pattern.node?.span,
  };
  const resolved = type ? prune(type) : undefined;
  if (pattern.kind === "PTuple") {
    const itemTypes = resolved?.tag === "tuple" ? resolved.items : [];
    return {
      origin,
      type,
      provenance,
      tupleItems: pattern.items.map((item, index) =>
        patternSource(item, itemTypes[index], provenance)
      ),
    };
  }
  if (pattern.kind === "PAscribed") {
    return {
      ...patternSource(pattern.pattern, type, provenance),
      origin,
    };
  }
  return provenance ? typedSource(origin, type, provenance) : { origin };
}

function sourceAt(source: TypeSource | undefined, path: DiffPath): ConstraintOrigin | undefined {
  let current = source;
  let last = current?.origin;
  let lastNote = current?.notes?.[0]?.message;
  for (const segment of path) {
    if (!current) break;
    last = current.origin ?? last;
    lastNote = current.notes?.[0]?.message ?? lastNote;
    current = childSource(current, segment);
  }
  const origin = originForSource(current) ?? last;
  const note = current?.notes?.[0]?.message ?? lastNote;
  return origin && note ? { ...origin, note } : origin;
}

export function sourceAtPath(
  source: TypeSource | undefined,
  path: DiffPath,
): TypeSource | undefined {
  let current = source;
  for (const segment of path) {
    if (!current) break;
    current = childSource(current, segment);
  }
  return current;
}

function primaryOriginForSource(
  source: TypeSource | undefined,
  path: DiffPath,
): ConstraintOrigin | undefined {
  let current = source;
  let functionDefinition: ConstraintOrigin | undefined;
  // A unary call source already identifies the offending argument. Packed multi-argument
  // sources have no origin until the conflict path selects an individual slot.
  if (current?.origin) return current.origin;
  for (const [index, segment] of path.entries()) {
    current = current ? childSource(current, segment) : undefined;
    if (current?.origin) {
      const resolved = current.type ? prune(current.type) : undefined;
      const callbackPath = path.slice(index + 1);
      // A callback result collision belongs to its use in this application. Keep parameter
      // collisions at their specific parameter, where an annotation can impose the type.
      if (resolved?.tag === "fn" && callbackPath[0]?.kind === "fn-result") {
        return current.origin;
      }
      if (resolved?.tag === "fn" && callbackPath.some((part) => part.kind === "fn-param")) {
        functionDefinition = current.definition ?? current.origin;
        continue;
      }
      return current.origin;
    }
  }
  return functionDefinition;
}

function originWithDocument(
  origin: ConstraintOrigin,
  document: { filePath: string; source: string } | undefined,
): ConstraintOrigin {
  if (!document) return origin;
  const derivedFrom = origin.derivedFrom?.map((derived) => originWithDocument(derived, document));
  return {
    ...origin,
    ...(origin.filePath === undefined ? document : {}),
    ...(derivedFrom ? { derivedFrom } : {}),
  };
}

function originForSource(source: TypeSource | undefined): ConstraintOrigin | undefined {
  if (!source) return undefined;
  const origin = source.origin ? originWithDocument(source.origin, source.document) : undefined;
  const derivedFrom = (source.derivedFrom ?? [])
    .map((derived) => originForSource(inheritSourceDocument(source, derived)))
    .filter((item): item is ConstraintOrigin => !!item);
  // A deferred projection can commit after a lambda's source shape was captured.
  // Read that commitment when constructing the collision, not only at capture time.
  const committed = source.type && source.provenance
    ? commitmentOriginForType(source.type, source.provenance)
    : undefined;
  if (
    committed && containsProjectionOrigin(committed) && (committed.message !== origin?.message ||
      committed.span?.start !== origin?.span?.start)
  ) derivedFrom.push(originWithDocument(committed, source.document));
  if (!origin) return derivedFrom[0];
  return derivedFrom.length > 0 ? { ...origin, derivedFrom } : origin;
}

function containsProjectionOrigin(origin: ConstraintOrigin): boolean {
  return origin.message.startsWith("record projection ") ||
    (origin.derivedFrom ?? []).some(containsProjectionOrigin);
}

function childSource(source: TypeSource, segment: DiffPathSegment): TypeSource | undefined {
  if (source.instantiatedFrom && source.type && source.provenance) {
    const type = childType(source.type, segment);
    const definition = childSource(source.instantiatedFrom, segment);
    if (type && definition) {
      const committed = commitmentOriginForType(type, source.provenance);
      return {
        ...definition,
        type,
        provenance: source.provenance,
        origin: committed ?? definition.origin,
        document: committed ? undefined : definition.document,
        instantiatedFrom: definition,
      };
    }
  }
  const committedSource = source.type?.tag === "var" && source.provenance
    ? source.provenance.get(source.type.id)?.commitment?.source
    : undefined;
  const committedChild = committedSource ? childSource(committedSource, segment) : undefined;
  if (committedChild) {
    return source.document && !committedChild.document
      ? { ...committedChild, document: source.document }
      : committedChild;
  }
  switch (segment.kind) {
    case "fn-param":
      return inheritSourceDocument(
        source,
        source.fnParams?.[segment.index] ?? childTypeSource(source, segment),
      );
    case "fn-result":
      return inheritSourceDocument(source, source.fnResult ?? childTypeSource(source, segment));
    case "tuple-item":
      return inheritSourceDocument(
        source,
        source.tupleItems?.[segment.index] ?? childTypeSource(source, segment),
      );
    case "record-field":
      return inheritSourceDocument(source, childTypeSource(source, segment));
    case "named-arg":
      return inheritSourceDocument(
        source,
        source.namedArgs?.[segment.index] ?? childTypeSource(source, segment),
      );
  }
}

function inheritSourceDocument(
  parent: TypeSource,
  child: TypeSource | undefined,
): TypeSource | undefined {
  return child && parent.document && !child.document
    ? { ...child, document: parent.document }
    : child;
}

function childTypeSource(source: TypeSource, segment: DiffPathSegment): TypeSource | undefined {
  if (!source.type || !source.provenance) return undefined;
  const type = childType(source.type, segment);
  if (!type) return undefined;
  const inferredOrigin = commitmentOriginForType(type, source.provenance) ??
    source.derivedFrom?.map(originForSource).find((origin) => !!origin);
  return {
    type,
    provenance: source.provenance,
    applicationOrigin: source.applicationOrigin,
    // A structural child such as the first parameter of an inferred callback may not contain a
    // type variable of its own. In that case its shape still came from the parent variable's
    // commitment (for example `render(None, ...)` committing a callback parameter to Option).
    origin: source.applicationOrigin ?? inferredOrigin,
    derivedFrom: source.applicationOrigin && inferredOrigin
      ? [{ origin: inferredOrigin }]
      : undefined,
  };
}

function childType(type: Ty, segment: DiffPathSegment): Ty | undefined {
  const resolved = prune(type);
  switch (segment.kind) {
    case "fn-param":
      return resolved.tag === "fn" ? resolved.params[segment.index] : undefined;
    case "fn-result":
      return resolved.tag === "fn" ? resolved.result : undefined;
    case "tuple-item":
      return resolved.tag === "tuple" ? resolved.items[segment.index] : undefined;
    case "record-field":
      return resolved.tag === "struct"
        ? resolved.fields.find((field) => field.name === segment.name)?.type
        : undefined;
    case "named-arg":
      return resolved.tag === "named" ? resolved.args[segment.index] : undefined;
  }
}

function commitmentOriginForType(
  type: Ty,
  provenance: TypeProvenance,
  seen = new Set<number>(),
): ConstraintOrigin | undefined {
  if (type.tag === "view") {
    return commitmentOriginForType(type.value, provenance, seen);
  }
  if (type.tag === "var") {
    if (seen.has(type.id)) return undefined;
    seen.add(type.id);
    const commitment = provenance.get(type.id)?.commitment;
    const downstream = commitment?.type
      ? commitmentOriginForType(commitment.type, provenance, seen)
      : type.instance
      ? commitmentOriginForType(type.instance, provenance, seen)
      : undefined;
    if (!commitment?.origin) return downstream;
    return downstream ? { ...commitment.origin, derivedFrom: [downstream] } : commitment.origin;
  }
  if (type.tag === "ffi") {
    return type.instance ? commitmentOriginForType(type.instance, provenance, seen) : undefined;
  }
  return undefined;
}

function payloadReturnSource(
  type: Ty,
  provenance: TypeProvenance,
  seen = new Set<number>(),
): TypeSource | undefined {
  if (type.tag === "view") return payloadReturnSource(type.value, provenance, seen);
  if (type.tag !== "var" || seen.has(type.id)) return undefined;
  seen.add(type.id);
  const commitment = provenance.get(type.id)?.commitment;
  if (commitment?.source?.payloadReturn?.wrapped) return commitment.source;
  const next = commitment?.type ?? type.instance;
  return next ? payloadReturnSource(next, provenance, seen) : undefined;
}

function commitmentOriginWithDownstream(
  commitment: TypeCommitment | undefined,
  provenance: TypeProvenance | undefined,
): ConstraintOrigin | undefined {
  if (!commitment) return;
  const downstream = provenance ? commitmentOriginForType(commitment.type, provenance) : undefined;
  if (!commitment.origin) return downstream;
  return downstream
    ? {
      ...commitment.origin,
      derivedFrom: [...(commitment.origin.derivedFrom ?? []), downstream],
    }
    : commitment.origin;
}

function originAsConstraint(origin: EvidenceOrigin): ConstraintOrigin {
  return {
    message: origin.message,
    node: origin.node,
    span: origin.span,
    filePath: origin.filePath,
    source: origin.source,
  };
}

function anchorFromEvidence(evidence: EvidenceOrigin | undefined, fallback?: AstNode) {
  return evidence?.span
    ? { kind: "source" as const, span: evidence.span }
    : sourceAnchor(evidence?.node ?? fallback);
}

function anchorFromOrigin(origin: ConstraintOrigin) {
  return origin.span
    ? { kind: "source" as const, span: origin.span, filePath: origin.filePath }
    : origin.node?.span
    ? { kind: "source" as const, span: origin.node.span, filePath: origin.filePath }
    : { kind: "generated" as const, label: origin.message };
}

function registerOriginSource(
  writer: ReturnType<typeof createDiagnosticWriter>,
  origin: ConstraintOrigin,
): void {
  if (origin.filePath && origin.source !== undefined) {
    writer.addSource(origin.filePath, origin.source);
  }
}

function visitChildren(node: Expr, visit: (node: Expr) => void) {
  switch (node.kind) {
    case "Tuple":
      node.items.forEach(visit);
      break;
    case "Record":
      node.fields.forEach((field) => visit(field.value));
      break;
    case "JsonObject":
      node.fields.forEach((field) => visit(field.value));
      break;
    case "JsonArray":
      node.items.forEach(visit);
      break;
    case "FfiGet":
      visit(node.receiver);
      break;
    case "FfiCall":
      visit(node.receiver);
      node.args.forEach(visit);
      break;
    case "FfiBindingCall":
      node.args.forEach(visit);
      break;
    case "Lambda":
      visit(node.body);
      break;
    case "Call":
      visit(node.callee);
      node.args.forEach(visit);
      break;
    case "If":
      visit(node.cond);
      visit(node.thenExpr);
      visit(node.elseExpr);
      break;
    case "Match":
      visit(node.value);
      node.arms.forEach((arm) => visit(arm.body));
      break;
    case "Panic":
      visit(node.message);
      break;
    case "Block":
      node.items.forEach((item) => {
        if (!isDecl(item)) visit(item);
      });
      visit(node.result);
      break;
    case "Binary":
      visit(node.left);
      visit(node.right);
      break;
    case "Unary":
      visit(node.value);
      break;
  }
}
