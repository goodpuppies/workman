import { PATTERN_LITERAL_TYPES } from "../numeric.ts";
import { sequenceType } from "../taint.ts";
import type { Expr, LongId, Pattern } from "../ast.ts";
import { parseLongId } from "../ast.ts";
import {
  BoolTy,
  CharTy,
  type Env,
  fieldSelectableRecordTypes,
  fresh,
  freshIntegerLiteral,
  instantiate,
  instantiateRecordFields,
  knownTypeInfos,
  named,
  prune,
  Real64Ty,
  type Scheme,
  StringTy,
  tuple,
  type Ty,
  type TypeDeclInfo,
  type TypeEnv,
  type TypeInfo,
  typeInfoById,
  VoidTy,
} from "../types.ts";
import {
  constrainAt,
  rememberPatternBindingSource,
  type TypeProvenance,
  type TypeSource,
} from "./provenance.ts";
import { expandCallArg } from "./shared.ts";
import { lookupLongValue, type StrEnv } from "./environment.ts";
import {
  originForScheme,
  recordPatternFact,
  recordPatternType,
  recordRecordFieldFact,
  type TypeFacts,
} from "./type_facts.ts";
import { elaborateConstraint } from "./constraints.ts";

export function showPattern(pattern: Pattern): string {
  switch (pattern.kind) {
    case "PWildcard":
      return "_";
    case "PVar":
      return pattern.name;
    case "PInt":
      return pattern.exact ?? String(pattern.value);
    case "PChar":
      return "'" + JSON.stringify(pattern.value).slice(1, -1).replaceAll("'", "\\'") + "'";
    case "PString":
      return JSON.stringify(pattern.value);
    case "PBool":
      return pattern.value ? "true" : "false";
    case "PVoid":
      return "void";
    case "PPinned":
      return pattern.name;
    case "PComputed":
      return "=(expression)";
    case "PTuple":
      return `(${pattern.items.map(showPattern).join(", ")})`;
    case "PRecord":
      return `.{ ${
        pattern.fields.map((f) => `${f.name} = ${showPattern(f.pattern)}`).join(", ")
      } }`;
    case "PCtor":
      return pattern.args.length
        ? `${pattern.name}(${pattern.args.map(showPattern).join(", ")})`
        : pattern.name;
    case "PAscribed":
      return `(${showPattern(pattern.pattern)} : type)`;
  }
}

export function inferPattern(
  p: Pattern,
  expected: Ty,
  env: Env,
  typeEnv: TypeEnv,
  strEnv: StrEnv,
  adts: Map<number, TypeDeclInfo>,
  binders = new Set<string>(),
  facts?: TypeFacts,
  provenance?: TypeProvenance,
  expectedSource?: TypeSource,
  inferComputed?: (expression: Expr) => Ty,
): Ty {
  if (facts) recordPatternType(facts, p, expected);
  switch (p.kind) {
    case "PComputed": {
      if (!inferComputed) {
        throw new Error("computed equality patterns are supported in match arms only");
      }
      const computed = inferComputed(p.value);
      constrainPattern(
        expected,
        computed,
        p,
        "InferPattern.Computed",
        "computed value matches the pattern subject",
        provenance,
        expectedSource,
      );
      return expected;
    }
    case "PWildcard":
      return expected;
    case "PVar": {
      if (binders.has(p.name)) throw new Error(`duplicate pattern binder ${p.name}`);
      binders.add(p.name);
      const scheme: Scheme = {
        vars: [],
        type: expected,
        status: "value",
        preserveStructuralRows: true,
      };
      env.set(p.name, scheme);
      rememberPatternBindingSource(scheme, p, expectedSource, provenance);
      if (facts) {
        recordPatternFact(facts, p, {
          subject: "pattern",
          instantiated: expected,
          origin: { name: p.name, source: "local" },
        });
      }
      return expected;
    }
    case "PPinned": {
      const scheme = lookupPatternValue(env, strEnv, p.name, p.path);
      if (!scheme) throw new Error(`unknown pinned pattern ${p.name}`);
      const pinned = instantiate(scheme);
      constrainPattern(
        expected,
        pinned,
        p,
        "InferPattern.Pinned",
        "pinned pattern matches value",
        provenance,
        expectedSource,
      );
      if (facts) {
        recordPatternFact(facts, p, {
          subject: "pattern",
          instantiated: pinned,
          general: scheme,
          origin: originForScheme(p.name, scheme),
        });
      }
      return expected;
    }
    case "PInt":
      constrainPattern(
        expected,
        freshIntegerLiteral(p, false, false, PATTERN_LITERAL_TYPES),
        p,
        "InferPattern.Int",
        "integer pattern matches its selected numeric type",
        provenance,
        expectedSource,
      );
      return expected;
    case "PChar":
      constrainPattern(
        expected,
        CharTy,
        p,
        "InferPattern.Char",
        "character pattern matches Char",
        provenance,
        expectedSource,
      );
      return expected;
    case "PString":
      constrainPattern(
        expected,
        StringTy,
        p,
        "InferPattern.String",
        "string pattern matches String",
        provenance,
        expectedSource,
      );
      return expected;
    case "PBool":
      constrainPattern(
        expected,
        BoolTy,
        p,
        "InferPattern.Bool",
        "boolean pattern matches Bool",
        provenance,
        expectedSource,
      );
      return expected;
    case "PVoid":
      constrainPattern(
        expected,
        VoidTy,
        p,
        "InferPattern.Void",
        "void pattern matches Void",
        provenance,
        expectedSource,
      );
      return expected;
    case "PTuple": {
      const items = p.items.map(() => fresh());
      constrainPattern(
        expected,
        tuple(items),
        p,
        "InferPattern.Tuple",
        "tuple pattern matches tuple",
        provenance,
        expectedSource,
      );
      p.items.forEach((x, i) =>
        inferPattern(
          x,
          patternComponent(items[i], expected),
          env,
          typeEnv,
          strEnv,
          adts,
          binders,
          facts,
          provenance,
          componentSource(expectedSource, items[i], expectedSource?.tupleItems?.[i]),
          inferComputed,
        )
      );
      return expected;
    }
    case "PRecord": {
      rejectDuplicateFields(p.fields.map((field) => field.name));
      const record = recordPatternTarget(expected, p.fields.map((field) => field.name), typeEnv);
      constrainPattern(
        expected,
        record.type,
        p,
        "InferPattern.Record",
        "record pattern matches record type",
        provenance,
        expectedSource,
      );
      const fields = instantiateRecordFields(record.info, record.type.args);
      for (const field of p.fields) {
        const expectedField = fields.find((item) => item.name === field.name);
        if (!expectedField) throw new Error(`${record.info.name} has no field ${field.name}`);
        if (facts) recordRecordFieldFact(facts, field, record.info, expectedField.type);
        inferPattern(
          field.pattern,
          patternComponent(expectedField.type, expected),
          env,
          typeEnv,
          strEnv,
          adts,
          binders,
          facts,
          provenance,
          componentSource(expectedSource, expectedField.type),
          inferComputed,
        );
      }
      return expected;
    }
    case "PCtor": {
      const scheme = lookupPatternValue(env, strEnv, p.name, p.path);
      if (!scheme) throw new Error(`unknown constructor ${p.name}`);
      if (scheme.status !== "constructor") throw new Error(`${p.name} is not a constructor`);
      const ctor = instantiate(scheme);
      if (facts) {
        recordPatternFact(facts, p, {
          subject: "constructor",
          instantiated: ctor,
          general: scheme,
          origin: originForScheme(p.name, scheme),
        });
      }
      if (ctor.tag === "fn") {
        const args = constructorPatternArgs(ctor, p);
        if (args.length !== p.args.length) {
          throw new Error(`${p.name} expects ${args.length} patterns`);
        }
        constrainPattern(
          expected,
          ctor.result,
          p,
          "InferPattern.ConstructorResult",
          "constructor pattern result matches scrutinee",
          provenance,
          expectedSource,
        );
        p.args.forEach((x, i) =>
          inferPattern(
            x,
            patternComponent(args[i], expected),
            env,
            typeEnv,
            strEnv,
            adts,
            binders,
            facts,
            provenance,
            componentSource(expectedSource, args[i]),
            inferComputed,
          )
        );
      } else {
        if (p.args.length !== 0) throw new Error(`${p.name} does not carry values`);
        constrainPattern(
          expected,
          ctor,
          p,
          "InferPattern.NullaryConstructor",
          "nullary constructor pattern matches scrutinee",
          provenance,
          expectedSource,
        );
      }
      return expected;
    }
    case "PAscribed": {
      const annotation = elaborateConstraint(p.annotation, { typeEnv, strEnv, facts }, p.node);
      constrainPattern(
        expected,
        annotation,
        p,
        "InferConstraint.Pattern",
        "pattern matches written type constraint",
        provenance,
        expectedSource,
      );
      inferPattern(
        p.pattern,
        annotation,
        env,
        typeEnv,
        strEnv,
        adts,
        binders,
        facts,
        provenance,
        expectedSource,
        inferComputed,
      );
      return expected;
    }
  }
}

export function inferBindingPattern(
  pattern: Pattern,
  expected: Ty,
  env: Env,
  typeEnv: TypeEnv,
  strEnv: StrEnv,
  out: Map<string, Ty>,
  binders = new Set<string>(),
  facts?: TypeFacts,
) {
  if (facts) recordPatternType(facts, pattern, expected);
  switch (pattern.kind) {
    case "PComputed":
      throw new Error("computed equality patterns are supported in match arms only");
    case "PVar":
      if (binders.has(pattern.name)) throw new Error(`duplicate pattern binder ${pattern.name}`);
      binders.add(pattern.name);
      out.set(pattern.name, expected);
      if (facts) {
        recordPatternFact(facts, pattern, {
          subject: "pattern",
          instantiated: expected,
          origin: { name: pattern.name, source: "local" },
        });
      }
      return;
    case "PWildcard":
      return;
    case "PInt":
      constrainPattern(
        expected,
        freshIntegerLiteral(pattern, false, false, PATTERN_LITERAL_TYPES),
        pattern,
        "InferBindingPattern.Int",
        "integer let pattern matches its selected numeric type",
      );
      return;
    case "PChar":
      constrainPattern(
        expected,
        CharTy,
        pattern,
        "InferBindingPattern.Char",
        "character let pattern matches Char",
      );
      return;
    case "PString":
      constrainPattern(
        expected,
        StringTy,
        pattern,
        "InferBindingPattern.String",
        "string let pattern matches String",
      );
      return;
    case "PBool":
      constrainPattern(
        expected,
        BoolTy,
        pattern,
        "InferBindingPattern.Bool",
        "boolean let pattern matches Bool",
      );
      return;
    case "PVoid":
      constrainPattern(
        expected,
        VoidTy,
        pattern,
        "InferBindingPattern.Void",
        "void let pattern matches Void",
      );
      return;
    case "PTuple": {
      const items = pattern.items.map(() => fresh());
      constrainPattern(
        expected,
        tuple(items),
        pattern,
        "InferBindingPattern.Tuple",
        "tuple let pattern matches tuple",
      );
      pattern.items.forEach((item, i) =>
        inferBindingPattern(
          item,
          patternComponent(items[i], expected),
          env,
          typeEnv,
          strEnv,
          out,
          binders,
          facts,
        )
      );
      return;
    }
    case "PRecord": {
      rejectDuplicateFields(pattern.fields.map((field) => field.name));
      const record = recordPatternTarget(
        expected,
        pattern.fields.map((field) => field.name),
        typeEnv,
      );
      constrainPattern(
        expected,
        record.type,
        pattern,
        "InferBindingPattern.Record",
        "record let pattern matches record type",
      );
      const fields = instantiateRecordFields(record.info, record.type.args);
      for (const field of pattern.fields) {
        const expectedField = fields.find((item) => item.name === field.name);
        if (!expectedField) throw new Error(`${record.info.name} has no field ${field.name}`);
        if (facts) recordRecordFieldFact(facts, field, record.info, expectedField.type);
        inferBindingPattern(
          field.pattern,
          patternComponent(expectedField.type, expected),
          env,
          typeEnv,
          strEnv,
          out,
          binders,
          facts,
        );
      }
      return;
    }
    case "PCtor": {
      const scheme = lookupPatternValue(env, strEnv, pattern.name, pattern.path);
      if (!scheme) throw new Error(`unknown constructor ${pattern.name}`);
      if (scheme.status !== "constructor") {
        throw new Error(`${pattern.name} is not a constructor`);
      }
      const ctor = instantiate(scheme);
      if (facts) {
        recordPatternFact(facts, pattern, {
          subject: "constructor",
          instantiated: ctor,
          general: scheme,
          origin: originForScheme(pattern.name, scheme),
        });
      }
      if (ctor.tag === "fn") {
        const args = constructorPatternArgs(ctor, pattern);
        if (args.length !== pattern.args.length) {
          throw new Error(`${pattern.name} expects ${args.length} patterns`);
        }
        constrainPattern(
          expected,
          ctor.result,
          pattern,
          "InferBindingPattern.ConstructorResult",
          "constructor let pattern result matches value",
        );
        pattern.args.forEach((item, i) =>
          inferBindingPattern(
            item,
            patternComponent(args[i], expected),
            env,
            typeEnv,
            strEnv,
            out,
            binders,
            facts,
          )
        );
      } else {
        if (pattern.args.length !== 0) throw new Error(`${pattern.name} does not carry values`);
        constrainPattern(
          expected,
          ctor,
          pattern,
          "InferBindingPattern.NullaryConstructor",
          "nullary constructor let pattern matches value",
        );
      }
      return;
    }
    case "PAscribed": {
      const annotation = elaborateConstraint(
        pattern.annotation,
        { typeEnv, strEnv, facts },
        pattern.node,
      );
      constrainPattern(
        expected,
        annotation,
        pattern,
        "InferBindingConstraint.Pattern",
        "binding pattern matches written type constraint",
      );
      inferBindingPattern(
        pattern.pattern,
        annotation,
        env,
        typeEnv,
        strEnv,
        out,
        binders,
        facts,
      );
      return;
    }
    default:
      throw new Error("unsupported let pattern");
  }
}

// Constructor patterns are normalized to one pattern per parameter, so later passes see one
// shape: a lone `_` ignores a payload of any arity, and a constructor whose one parameter is a
// type variable takes several patterns as one tuple, the way `Some(1, "a")` packs its arguments.
function constructorPatternArgs(
  ctor: Extract<Ty, { tag: "fn" }>,
  pattern: Extract<Pattern, { kind: "PCtor" }>,
): Ty[] {
  const args = ctor.params.length === 1 ? expandCallArg(ctor.params[0]) : ctor.params;
  const given = pattern.args;
  if (args.length > 1 && given.length === 1 && given[0].kind === "PWildcard") {
    pattern.args = args.map(() => ({ kind: "PWildcard", node: given[0].node }));
  } else if (args.length === 1 && given.length > 1 && prune(args[0]).tag === "var") {
    pattern.args = [{ kind: "PTuple", items: given, node: pattern.node }];
  }
  return args;
}

function lookupPatternValue(env: Env, strEnv: StrEnv, name: string, path?: LongId) {
  const resolved = path ?? parseLongId(name);
  const qualifier = resolved.qualifiers[0];
  return qualifier && strEnv.has(qualifier) ? lookupLongValue(strEnv, resolved) : env.get(name);
}

// A nested pattern constrains one component, rather than the entire match input.
// Keep its location without attributing the component's type to the whole value.
function componentSource(
  parent: TypeSource | undefined,
  type: Ty,
  component?: TypeSource,
): TypeSource | undefined {
  if (component) return { ...component, type };
  if (!parent) return undefined;
  return {
    origin: parent.origin ? { ...parent.origin, message: "matched component" } : undefined,
    type,
    provenance: parent.provenance,
    document: parent.document,
  };
}

function constrainPattern(
  left: Ty,
  right: Ty,
  pattern: Pattern,
  rule: string,
  role: string,
  provenance?: TypeProvenance,
  expectedSource?: TypeSource,
) {
  constrainAt(left, right, pattern, undefined, [], provenance, {
    message: showPattern(pattern),
    node: pattern.node,
    span: pattern.node?.span,
  }, {
    sources: {
      left: expectedSource ? { ...expectedSource, type: left } : undefined,
      right: {
        origin: {
          message: `pattern ${showPattern(pattern)}`,
          node: pattern.node,
          span: pattern.node?.span,
        },
        type: right,
        provenance,
      },
    },
    primarySource: "right",
    premise: {
      rule,
      role,
      subject: showPattern(pattern),
      leftRole: "expected",
      rightRole: "pattern",
    },
  });
}

export function patternBinders(pattern: Pattern): string[] {
  switch (pattern.kind) {
    case "PVar":
      return [pattern.name];
    case "PTuple":
      return pattern.items.flatMap(patternBinders);
    case "PRecord":
      return pattern.fields.flatMap((field) => patternBinders(field.pattern));
    case "PCtor":
      return pattern.args.flatMap(patternBinders);
    case "PAscribed":
      return patternBinders(pattern.pattern);
    default:
      return [];
  }
}

function recordPatternTarget(
  expected: Ty,
  names: string[],
  typeEnv: TypeEnv,
): { info: TypeInfo; type: Extract<Ty, { tag: "named" }> } {
  const target = prune(expected);
  if (target.tag === "named") {
    const info = typeInfoById(typeEnv, target.id);
    if (!info?.recordFields) throw new Error(`${target.name} is not a record type`);
    return { info, type: target };
  }
  if (target.tag === "var") {
    const candidates = findRecordTypes(typeEnv, names);
    if (candidates.length === 0) throw new Error("no matching record type");
    if (candidates.length > 1) throw new Error("ambiguous record pattern");
    const info = candidates[0];
    const record = named(info, Array.from({ length: info.arity }, () => fresh())) as Extract<
      Ty,
      { tag: "named" }
    >;
    return { info, type: record };
  }
  throw new Error("record pattern requires a record type");
}

function findRecordTypes(typeEnv: TypeEnv, names: string[]): TypeInfo[] {
  return fieldSelectableRecordTypes(typeEnv).filter((info) => {
    if (!info.recordFields) return false;
    const fields = info.recordFields.map((field) => field.name);
    return names.every((name) => fields.includes(name));
  });
}

function rejectDuplicateFields(names: string[]) {
  const seen = new Set<string>();
  for (const name of names) {
    if (seen.has(name)) throw new Error(`duplicate record field ${name}`);
    seen.add(name);
  }
}

let inMatchArm = false;

/** A `match` carries its scrutinee's `!` on its result, so arm bindings keep their own positions. */
export function setMatchArm(value: boolean): boolean {
  const previous = inMatchArm;
  inMatchArm = value;
  return previous;
}

function patternComponent(component: Ty, aggregate: Ty): Ty {
  return inMatchArm ? component : sequenceType([], component, [aggregate]);
}
