import type { AstNode, SourceSpan } from "./source.ts";
import { diagnosticTypeName, prune, type Ty } from "./types.ts";
import type { DiffPath } from "./type_diff.ts";

export type EvidenceId = string;
export type DiagnosticId = EvidenceId;
export type RuleFrameId = EvidenceId;
export type PremiseId = EvidenceId;
export type ConstraintId = EvidenceId;
export type ClaimId = EvidenceId;
export type TypeSnapshotId = EvidenceId;

export type SourceAnchor =
  | { kind: "source"; span: SourceSpan; filePath?: string }
  | { kind: "generated"; label: string }
  | { kind: "recovery"; step: EvidenceId; label: string };

export type RuleFrame = {
  id: RuleFrameId;
  rule: string;
  subject: string;
  anchor: SourceAnchor;
  path: string[];
};

export type Premise = {
  id: PremiseId;
  role: string;
  predicate: Predicate;
  origin: SourceAnchor;
};

export type Predicate =
  | { kind: "equal"; left: string; right: string; domain: "type" }
  | { kind: "present"; subject: string; syntaxCategory: string }
  | { kind: "token-is"; subject: string; tokenKind: string }
  | { kind: "well-formed"; subject: string; syntaxCategory: string }
  | { kind: "delimited"; subject: string; openKind: string; closeKind: string }
  | { kind: "separated"; subject: string; separatorKind: string };

export type Claim =
  | {
    kind: "has-type";
    subject: string;
    type: TypeSnapshotId;
  }
  | {
    kind: "fact";
    subject: string;
    text: string;
  };

export type Violation =
  | {
    kind: "contradicted";
    observed: { left: TypeSnapshotId; right: TypeSnapshotId };
    conflictPath: DiffPath;
    context?: string;
    origins?: { left?: string; right?: string };
  }
  | {
    kind: "unsatisfied";
    message: string;
  }
  | {
    kind: "missing";
    observedBoundary: string;
  }
  | {
    kind: "unexpected";
    observedToken: string;
    expected: string[];
  }
  | {
    kind: "malformed";
    observedRange: SourceSpan;
  }
  | {
    kind: "unclosed";
    openToken: string;
    observedBoundary: string;
  };

export type Failure = {
  frame: RuleFrame;
  premise: Premise;
  violation: Violation;
};

export type TypeSnapshot = {
  id: TypeSnapshotId;
  rendered: string;
  shape: TypeSnapshotShape;
};

export type TypeSnapshotShape =
  | { kind: "named-var"; id: number; name: string }
  /** `numeric`: the types an undecided literal or operand can still become. */
  | { kind: "anonymous-var"; id: number; numeric?: readonly string[] }
  | { kind: "ffi"; id: number; path: string }
  | { kind: "primitive"; name: string }
  | { kind: "function"; params: TypeSnapshotId[]; result: TypeSnapshotId }
  | { kind: "tuple"; items: TypeSnapshotId[] }
  | { kind: "struct"; fields: { name: string; type: TypeSnapshotId }[] }
  | { kind: "named"; typeId: number; name: string; args: TypeSnapshotId[] };

export type SupportEntry =
  | {
    kind: "claim";
    id: ClaimId;
    claim: Claim;
    origin: SourceAnchor;
  }
  | {
    kind: "constraint";
    id: ConstraintId;
    frame: RuleFrameId;
    premise: PremiseId;
    left: TypeSnapshotId;
    right: TypeSnapshotId;
    roles: ConstraintRole[];
    origin: SourceAnchor;
  }
  | {
    kind: "substitution";
    id: EvidenceId;
    variable: TypeSnapshotId;
    target: TypeSnapshotId;
    constraint: ConstraintId;
    path: DiffPath;
  }
  | {
    kind: "collision";
    id: EvidenceId;
    constraint: ConstraintId;
    left: TypeSnapshotId;
    right: TypeSnapshotId;
    path: DiffPath;
  }
  | {
    kind: "note";
    id: EvidenceId;
    message: string;
    origin: SourceAnchor;
  }
  | {
    kind: "recovery";
    id: EvidenceId;
    action: string;
    anchor: SourceAnchor;
    insertedText: string;
    fallbackNode: string;
    fallbackCategory: string;
    repairClass: "autoFix" | "optionalCanonical" | "recoveryOnly";
  };

export type SupportGraph = {
  entries: SupportEntry[];
  edges: { from: EvidenceId; to: EvidenceId; role: string }[];
  roots: EvidenceId[];
  types: TypeSnapshot[];
  sources?: { filePath: string; source: string }[];
};

export type AuditableDiagnostic = {
  id: DiagnosticId;
  code: string;
  severity: "error" | "warning" | "information" | "hint";
  primary: SourceAnchor;
  failure: Failure;
  support: SupportGraph;
  repairs: Repair[];
  dependsOn: DiagnosticId[];
};

export type Repair = {
  id: EvidenceId;
  description: string;
  edits: { span: SourceSpan; text: string }[];
  makesTrue: PremiseId;
  requires: EvidenceId[];
  applicability: "safe" | "suggested";
};

export type PremiseContext = {
  frame: RuleFrame;
  premise: Premise;
  roles: ConstraintRole[];
  origin: SourceAnchor;
};

export type ConstraintRole = {
  term: string;
  role: string;
  snapshot: TypeSnapshotId;
  claim?: ClaimId;
};

export type DiagnosticWriter = {
  nextId(prefix?: string): EvidenceId;
  snapshotType(type: Ty): TypeSnapshotId;
  add(entry: SupportEntry): void;
  addEdge(edge: { from: EvidenceId; to: EvidenceId; role: string }): void;
  addSource(filePath: string, source: string): void;
  buildSupport(roots: EvidenceId[]): SupportGraph;
};

export function createDiagnosticWriter(): DiagnosticWriter {
  let next = 0;
  const entries: SupportEntry[] = [];
  const edges: { from: EvidenceId; to: EvidenceId; role: string }[] = [];
  const types: { id: TypeSnapshotId; shape: TypeSnapshotShape }[] = [];
  const sources = new Map<string, string>();

  const writer: DiagnosticWriter = {
    nextId(prefix = "e") {
      next += 1;
      return `${prefix}${next}`;
    },
    snapshotType(type: Ty) {
      const id = writer.nextId("t");
      const shape = snapshotShape(type, writer);
      types.push({ id, shape });
      return id;
    },
    add(entry) {
      entries.push(entry);
    },
    addEdge(edge) {
      edges.push(edge);
    },
    addSource(filePath, source) {
      sources.set(filePath, source);
    },
    buildSupport(roots) {
      // Capture shapes before unification mutates them, but only render evidence for a failure.
      // Children precede their parents in the snapshot list.
      const renderedTypes = new Map<TypeSnapshotId, string>();
      const snapshots = types.map(({ id, shape }) => {
        const rendered = renderShape(shape, renderedTypes);
        renderedTypes.set(id, rendered);
        return { id, shape, rendered };
      });
      return {
        entries: [...entries],
        edges: [...edges],
        roots,
        types: snapshots,
        sources: [...sources].map(([filePath, source]) => ({ filePath, source })),
      };
    },
  };

  return writer;
}

export function premiseContext(
  rule: string,
  role: string,
  subject: string,
  node?: AstNode,
  ids: { frame: RuleFrameId; premise: PremiseId } = { frame: "frame", premise: "premise" },
  roles: ConstraintRole[] = [],
): PremiseContext {
  const anchor = sourceAnchor(node);
  return {
    frame: {
      id: ids.frame,
      rule,
      subject,
      anchor,
      path: rule.split("."),
    },
    premise: {
      id: ids.premise,
      role,
      predicate: { kind: "equal", left: "left", right: "right", domain: "type" },
      origin: anchor,
    },
    roles,
    origin: anchor,
  };
}

export function sourceAnchor(node?: AstNode): SourceAnchor {
  return node?.span ? { kind: "source", span: node.span } : { kind: "generated", label: "unknown" };
}

function snapshotShape(type: Ty, writer: DiagnosticWriter): TypeSnapshotShape {
  const resolved = prune(type);
  switch (resolved.tag) {
    case "var":
      return resolved.name
        ? { kind: "named-var", id: resolved.id, name: resolved.name }
        : resolved.numeric
        ? {
          kind: "anonymous-var",
          id: resolved.id,
          numeric: resolved.numeric.candidates.map((type) => type.name),
        }
        : { kind: "anonymous-var", id: resolved.id };
    case "ffi":
      return { kind: "ffi", id: resolved.id, path: resolved.path.join(".") };
    case "prim":
      return { kind: "primitive", name: resolved.name };
    case "fn":
      return {
        kind: "function",
        params: resolved.params.map((param) => writer.snapshotType(param)),
        result: writer.snapshotType(resolved.result),
      };
    case "tuple":
      return { kind: "tuple", items: resolved.items.map((item) => writer.snapshotType(item)) };
    case "struct":
      return {
        kind: "struct",
        fields: resolved.fields.map((field) => ({
          name: field.name,
          type: writer.snapshotType(field.type),
        })),
      };
    case "named":
      return {
        kind: "named",
        typeId: resolved.id,
        name: diagnosticTypeName(resolved.id, resolved.name),
        args: resolved.args.map((arg) => writer.snapshotType(arg)),
      };
  }
}

function renderShape(shape: TypeSnapshotShape, renderedTypes: Map<TypeSnapshotId, string>): string {
  const render = (id: TypeSnapshotId) => renderedTypes.get(id) ?? id;
  const functionDomain = (params: readonly TypeSnapshotId[]): string => {
    if (params.length === 0) return "Void";
    if (params.length > 1) return `(${params.map(render).join(", ")})`;
    const rendered = render(params[0]);
    return rendered.includes(" -> ") ? `(${rendered})` : rendered;
  };
  switch (shape.kind) {
    case "named-var":
      return shape.name;
    case "anonymous-var":
      // Real-only and integer-only domains are actionable in a collision. Keep the
      // unrestricted arithmetic class generic, as it carries no further distinction.
      return shape.numeric && (shape.numeric.length <= 3 ||
          shape.numeric.every((name) => !name.startsWith("Real")))
        ? shape.numeric.join(" or ")
        : `'${shape.id}`;
    case "ffi":
      return `?ffi#${shape.id}:${shape.path}`;
    case "primitive":
      return shape.name;
    case "function":
      return `${functionDomain(shape.params)} -> ${render(shape.result)}`;
    case "tuple":
      return `(${shape.items.map(render).join(", ")})`;
    case "struct":
      return `{ ${
        shape.fields.map((field) => `${field.name}: ${render(field.type)}`).join(", ")
      } }`;
    case "named":
      return shape.args.length ? `${shape.name}<${shape.args.map(render).join(", ")}>` : shape.name;
  }
}
