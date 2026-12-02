import { taintedType } from "../taint.ts";
import { fn, prune } from "../types.ts";
import type { Decl } from "../ast.ts";
import type { Env, Ty, TypeEnv } from "../types.ts";
import { generalize, typeFromAst } from "../types.ts";
import { rejectDuplicates } from "./decl_helpers.ts";
import { isDeclaredUnsafeImportSpec } from "../ffi/import_policy.ts";
import { bindStructure, bindValue, staticEnv, type StrEnv } from "./environment.ts";
import { recordTypeExpressionFact, recordTypeReferenceFact, type TypeFacts } from "./type_facts.ts";
import { rememberSchemeDeclarationSource } from "./provenance.ts";

type JsImportDecl = Extract<Decl, { kind: "JsImportDecl" }>;

export function addJsImport(
  env: Env,
  typeEnv: TypeEnv,
  strEnv: StrEnv,
  decl: JsImportDecl,
  facts: TypeFacts,
) {
  if (decl.clause.kind === "Namespace") {
    if (env.has(decl.clause.alias) && !env.get(decl.clause.alias)?.standardLibrary) {
      throw new Error(`duplicate value import ${decl.clause.alias}`);
    }
    // C namespace imports arrive with every member's type filled by the FFI
    // preparation pass; they bind as a structure like a named+alias import.
    if (decl.clause.specs) {
      const targetEnv = staticEnv();
      for (const spec of decl.clause.specs) {
        if (!spec.type) {
          throw new Error(`unknown C import ${jsTargetLabel(decl.target)}.${spec.name}`);
        }
        const type = typeFromAst(spec.type, typeEnv, new Map(), {
          allowFreeVars: true,
          strEnv,
          onResolveName: (expression, resolved, qualifier) =>
            recordTypeReferenceFact(facts, expression, resolved, qualifier),
          onResolveType: (expression, type) => recordTypeExpressionFact(facts, expression, type),
        });
        const scheme = {
          ...generalize(env, foreignType(type)),
          status: "value" as const,
          jsImport: true,
          cImport: true,
        };
        rememberSchemeDeclarationSource(scheme, {
          message: `${spec.sourceName ?? spec.name} import type`,
          node: spec.type.node ?? spec.node,
          span: spec.type.node?.span ?? spec.node?.span,
        });
        bindValue(targetEnv, spec.name, scheme);
        facts.jsImportSchemes.set(spec, scheme);
      }
      // The namespace structure may already carry qualified type bindings
      // (generated RecordDecls bind `Alias.Type` directly); overlay values
      // instead of replacing it.
      const structure = strEnv.get(decl.clause.alias) ?? staticEnv();
      for (const [name, memberScheme] of targetEnv.valEnv) {
        bindValue(structure, name, memberScheme);
      }
      bindStructure(staticEnv(strEnv, typeEnv, env), decl.clause.alias, structure);
      return;
    }
    const type = typeFromAst(
      { kind: "TName", name: "Js.Object", args: [] },
      typeEnv,
      new Map(),
      { strEnv },
    );
    const scheme = {
      ...generalize(env, foreignType(type)),
      status: "value" as const,
      jsImport: true,
    };
    rememberSchemeDeclarationSource(scheme, {
      message: `${decl.clause.alias} namespace import`,
      node: decl.node,
      span: decl.node?.span,
    });
    bindValue(
      staticEnv(strEnv, typeEnv, env),
      decl.clause.alias,
      scheme,
    );
    facts.jsImportSchemes.set(decl, scheme);
    return;
  }
  if (decl.clause.all && decl.target.kind !== "CHeader") {
    throw new Error(
      "unqualified wildcard FFI imports require c.header; use '* as Name' for other FFI targets",
    );
  }
  rejectDuplicates(decl.clause.specs.map((spec) => spec.alias ?? spec.name), "JS import");
  const targetEnv = decl.clause.alias ? staticEnv() : staticEnv(strEnv, typeEnv, env);
  for (const spec of decl.clause.specs) {
    const name = spec.alias ?? spec.name;
    if (targetEnv.valEnv.has(name) && !targetEnv.valEnv.get(name)?.standardLibrary) {
      throw new Error(`duplicate value import ${name}`);
    }
    if (!spec.type) {
      throw new Error(`unknown JS import ${jsTargetLabel(decl.target)}.${spec.name}`);
    }
    const type = typeFromAst(spec.type, typeEnv, new Map(), {
      allowFreeVars: true,
      strEnv,
      onResolveName: (expression, resolved, qualifier) =>
        recordTypeReferenceFact(facts, expression, resolved, qualifier),
      onResolveType: (expression, type) => recordTypeExpressionFact(facts, expression, type),
    });
    const scheme = {
      ...generalize(env, foreignType(type)),
      status: "value" as const,
      jsImport: true,
      ...(isDeclaredUnsafeImportSpec(decl, spec) ? { declaredJsImport: true } : {}),
      ...(decl.target.kind === "CHeader" || decl.target.kind === "CLib" ? { cImport: true } : {}),
    };
    rememberSchemeDeclarationSource(scheme, {
      message: `${spec.sourceName ?? name} import type`,
      node: spec.type.node ?? spec.node,
      span: spec.type.node?.span ?? spec.node?.span,
    });
    bindValue(targetEnv, name, scheme);
    facts.jsImportSchemes.set(spec, scheme);
  }
  if (decl.clause.alias) {
    bindStructure(staticEnv(strEnv, typeEnv, env), decl.clause.alias, targetEnv);
  }
}

function jsTargetLabel(target: JsImportDecl["target"]): string {
  if (target.kind === "JsGlobalRoot") return "globalThis";
  if (target.kind === "JsGlobal") return target.path;
  if (target.kind === "JsMeta") return "import.meta";
  if (target.kind === "JsModule") return target.specifier;
  if (target.kind === "JsWorker") return `worker ${target.specifier}`;
  if (target.kind === "JsConstructor") return `new ${target.path}`;
  if (target.kind === "CHeader") return `c.header ${target.header}`;
  if (target.kind === "CLib") return `c.lib ${target.name}`;
  return `receiver.${target.path.join(".")}`;
}

/** Catching foreign exceptions changes failure handling, not whether a call is effectful. */
function foreignType(type: Ty): Ty {
  const resolved = prune(type);
  return resolved.tag === "fn"
    ? fn(resolved.params, taintedType(resolved.result))
    : taintedType(type);
}
