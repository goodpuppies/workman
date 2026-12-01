import type { Expr } from "../../ast.ts";
import { isFieldAccessReceiver } from "../../ast.ts";
import { diagnosticError } from "../../diagnostic_model.ts";
import { hostFfiDescendsInto } from "../../region_traversal.ts";
import { jsRefCallMember, jsRefHasMemberPath, type JsTypeRef } from "../reflect/types.ts";
import {
  delayedReflectedReceiverFunctionValue,
  type ObjectAccess,
  objectReceiverCall,
  objectReceiverProperty,
  reflectedFunctionCallCandidate,
  reflectedReceiverCallCandidate,
  reflectedReceiverFunctionValue,
  reflectedReceiverProperty,
  rememberObjectParams,
  rememberUnannotatedParams,
} from "./receiver.ts";
import { rewriteBlock, rewriteMatchArms } from "./rewrite_blocks.ts";
import { rewriteDeclCalls } from "./rewrite_decl.ts";
import { type FfiBinding, type FfiVariant, refsForCallbackArg } from "../shared.ts";

let activeRecordFields = new Set<string>();
let activeWorkmanNamespaces = new Set<string>();

export function setActiveWorkmanNamespaces(names: Set<string>): Set<string> {
  const previous = activeWorkmanNamespaces;
  activeWorkmanNamespaces = names;
  return previous;
}

/** A namespace this module imports: a bare one in a type means its `Self` type, never a JS type. */
export function isActiveWorkmanNamespace(name: string): boolean {
  return activeWorkmanNamespaces.has(name);
}

function isWorkmanQualifiedName(name: string): boolean {
  const separator = name.indexOf(".");
  return separator > 0 && activeWorkmanNamespaces.has(name.slice(0, separator));
}

export function setActiveRecordFields(fields: Set<string>): Set<string> {
  const previous = activeRecordFields;
  activeRecordFields = fields;
  return previous;
}

// Set by the delayed FFI pass so reflected member rewrites can solve the FFI placeholder
// recorded for the original expression, the same way materialization does.
type FfiSolveHook = (original: Expr, internalName: string) => void;
let activeFfiSolve: FfiSolveHook | undefined;

export function setActiveFfiSolve(hook: FfiSolveHook | undefined): FfiSolveHook | undefined {
  const previous = activeFfiSolve;
  activeFfiSolve = hook;
  return previous;
}

function solveRewrittenFfi(original: Expr, callee: Expr) {
  if (callee.kind === "Var") activeFfiSolve?.(original, callee.name);
}

function authoredReceiverCallee(
  callee: Expr,
  call: Extract<Expr, { kind: "FfiCall" }>,
): Expr {
  if (callee.kind !== "Var" || call.receiver.kind !== "Var") return callee;
  return {
    ...callee,
    sourceName: `${call.receiver.sourceName ?? call.receiver.name}.${call.path.join(".")}`,
    node: call.receiver.node ?? call.node,
  };
}

// Reflected lowering synthesizes its receiver argument. Retain the authored
// receiver so editor occurrences keep their source location.
function preserveReceiverArgs(args: Expr[], receiver: Expr): Expr[] {
  return args.map((arg, index) =>
    index === 0 && arg.kind === "Var" && receiver.kind === "Var" &&
      arg.name === receiver.name
      ? receiver
      : arg
  );
}

export function rewriteExprCalls(
  expr: Expr,
  bindings: Map<string, FfiBinding>,
  selected: Set<string>,
  refs: Map<string, JsTypeRef>,
  objectAccess: Map<string, ObjectAccess>,
  importedTypeRefs: Map<string, JsTypeRef>,
): Expr {
  const rewrite = (child: Expr) =>
    rewriteExprCalls(child, bindings, selected, refs, objectAccess, importedTypeRefs);
  switch (expr.kind) {
    case "FfiGet": {
      if (expr.receiver.kind === "Var") {
        assertModuleNamespaceMember(expr.receiver.name, expr.path, refs, expr.node);
        const reflected = reflectedReceiverProperty(
          `${expr.receiver.name}.${expr.path.join(".")}`,
          bindings,
          selected,
          refs,
        );
        if (reflected) {
          if (reflected.kind === "Call") solveRewrittenFfi(expr, reflected.callee);
          return reflected.kind === "Call"
            ? { ...reflected, args: preserveReceiverArgs(reflected.args, expr.receiver) }
            : reflected;
        }
        const objectProperty = objectReceiverProperty(
          `${expr.receiver.name}.${expr.path.join(".")}`,
          bindings,
          selected,
          objectAccess,
          activeRecordFields,
          expr.node,
        );
        if (objectProperty) {
          return objectProperty.kind === "FfiGet"
            ? {
              ...objectProperty,
              receiver: expr.receiver,
              node: objectProperty.node ?? expr.node,
            }
            : {
              ...objectProperty,
              ...(objectProperty.kind === "Call"
                ? { args: preserveReceiverArgs(objectProperty.args, expr.receiver) }
                : {}),
              node: objectProperty.node ?? expr.node,
            };
        }
      }
      return {
        ...expr,
        receiver: rewrite(expr.receiver),
      };
    }
    case "FfiCall": {
      if (expr.receiver.kind === "Var") {
        assertModuleNamespaceMember(expr.receiver.name, expr.path, refs, expr.node);
        const reflected = reflectedReceiverCallCandidate(
          `${expr.receiver.name}.${expr.path.join(".")}`,
          expr.args,
          bindings,
          selected,
          refs,
          jsRefCallMember,
        );
        if (reflected) {
          solveRewrittenFfi(expr, reflected.callee);
          return {
            kind: "Call",
            callee: authoredReceiverCallee(reflected.callee, expr),
            args: rewriteArgsWithVariant(
              preserveReceiverArgs(reflected.args, expr.receiver),
              reflected.variant,
              bindings,
              selected,
              refs,
              objectAccess,
              importedTypeRefs,
            ),
            node: expr.node,
          };
        }
        const access = objectAccess.get(expr.receiver.name.split(".")[0]);
        const objectReceiver = isDottedRecordFieldReceiver(expr.receiver.name) &&
            access?.kind === "unresolved" && !access.foreign
          ? undefined
          : objectReceiverCall(
            `${expr.receiver.name}.${expr.path.join(".")}`,
            expr.args,
            bindings,
            selected,
            objectAccess,
            jsRefCallMember,
          );
        if (objectReceiver) {
          if ("variant" in objectReceiver) {
            solveRewrittenFfi(expr, objectReceiver.callee);
            return {
              kind: "Call",
              callee: authoredReceiverCallee(objectReceiver.callee, expr),
              args: rewriteArgsWithVariant(
                preserveReceiverArgs(objectReceiver.args, expr.receiver),
                objectReceiver.variant,
                bindings,
                selected,
                refs,
                objectAccess,
                importedTypeRefs,
              ),
              node: expr.node,
            };
          }
          if (objectReceiver.kind !== "FfiCall") return objectReceiver;
          const sameReceiver = objectReceiver.receiver.kind === "Var" &&
            objectReceiver.receiver.name === expr.receiver.name;
          return {
            ...objectReceiver,
            receiver: sameReceiver ? expr.receiver : objectReceiver.receiver,
            node: objectReceiver.node ?? expr.node,
            args: objectReceiver.args.map((arg) => rewrite(arg)),
          };
        }
      }
      return {
        ...expr,
        receiver: rewrite(expr.receiver),
        args: expr.args.map((arg) => rewrite(arg)),
      };
    }
    case "Var": {
      // Structure and value namespaces are independent. A local receiver with the same
      // spelling must not turn authored Workman qualification into JavaScript access.
      if (isWorkmanQualifiedName(expr.name)) return expr;
      const member = localDottedMember(expr.name, objectAccess);
      if (member) {
        return rewrite({
          kind: "FfiGet",
          receiver: { kind: "Var", name: member.base, node: expr.node },
          path: member.path,
          node: expr.node,
        });
      } else {
        assertDottedModuleNamespaceMember(expr.name, refs, expr.node);
        // `Box.new` as a value names the imported constructor, as it does in call position, not
        // a member called `new` on the class object. Eta-expand it into that call.
        const constructor = expr.name.endsWith(".new") ? bindings.get(expr.name) : undefined;
        if (constructor && constructor.variants.length > 0) {
          const arities = new Set(
            constructor.variants.map((variant) =>
              variant.type.kind === "TFn" ? variant.type.params.length : -1
            ),
          );
          const [arity] = arities;
          if (arities.size === 1 && arity >= 0) {
            const names = Array.from({ length: arity }, (_, index) => `__wm_new_arg_${index}`);
            return rewrite({
              kind: "Lambda",
              params: names.map((name) => ({
                pattern: { kind: "PVar", name, node: expr.node },
                node: expr.node,
              })),
              directives: [],
              body: {
                kind: "Call",
                callee: { kind: "Var", name: expr.name, node: expr.node },
                args: names.map((name) => ({ kind: "Var", name, node: expr.node })),
                node: expr.node,
              },
              node: expr.node,
            });
          }
          // Optional or overloaded constructor parameters leave the arity open; the class object
          // has no `new` member to fall back to.
          throw diagnosticError(
            new Error(
              `cannot determine JS FFI constructor arity for ${expr.name} as a first-class ` +
                `function; available arities: ${
                  [...arities].sort().join(", ")
                }. Call it in a lambda, as in (value) => ${expr.name}(value)`,
            ),
            expr.node,
          );
        }
        // The authored node lets tooling see the namespace receiver as a use of its import.
        const functionValue = reflectedReceiverFunctionValue(
          expr.name,
          bindings,
          selected,
          refs,
          undefined,
          expr.node,
        );
        const delayedFunctionValue = delayedReflectedReceiverFunctionValue(
          expr.name,
          refs,
          expr.node,
        );
        const property = reflectedReceiverProperty(
          expr.name,
          bindings,
          selected,
          refs,
          undefined,
          expr.node,
        );
        return functionValue ?? delayedFunctionValue ?? property ?? expr;
      }
      return expr;
    }
    case "Call": {
      if (expr.callee.kind === "Var") {
        if (isWorkmanQualifiedName(expr.callee.name)) {
          return { ...expr, args: expr.args.map(rewrite) };
        }
        const member = localDottedMember(expr.callee.name, objectAccess);
        if (member) {
          return rewrite({
            kind: "FfiCall",
            receiver: { kind: "Var", name: member.base, node: expr.callee.node },
            path: member.path,
            args: expr.args,
            node: expr.node,
          });
        }
        assertDottedModuleNamespaceMember(expr.callee.name, refs, expr.node);
        const reflectedFunction = reflectedFunctionCallCandidate(
          expr.callee.name,
          expr.args,
          bindings,
          selected,
          refs,
          objectAccess,
        );
        if (reflectedFunction) {
          return {
            ...expr,
            callee: {
              ...reflectedFunction.callee,
              ...(reflectedFunction.callee.kind === "Var"
                ? { sourceName: expr.callee.sourceName ?? expr.callee.name }
                : {}),
              node: expr.callee.node,
            },
            args: rewriteArgsWithVariant(
              reflectedFunction.args,
              reflectedFunction.variant,
              bindings,
              selected,
              refs,
              objectAccess,
              importedTypeRefs,
            ),
          };
        }
        const variants = bindings.get(expr.callee.name)?.variants ?? [];
        if (variants.length > 0) {
          return {
            kind: "FfiBindingCall",
            name: expr.callee.name,
            args: expr.args.map((arg) => rewrite(arg)),
            effect: commonBindingEffect(variants),
            node: expr.node,
          };
        }
        const receiver = isLocalDottedReceiver(expr.callee.name, objectAccess)
          ? undefined
          : reflectedReceiverCallCandidate(
            expr.callee.name,
            expr.args,
            bindings,
            selected,
            refs,
            jsRefCallMember,
          );
        if (receiver) {
          return {
            ...expr,
            callee: {
              ...receiver.callee,
              ...(receiver.callee.kind === "Var"
                ? { sourceName: expr.callee.sourceName ?? expr.callee.name }
                : {}),
              node: expr.callee.node,
            },
            args: rewriteArgsWithVariant(
              receiver.args,
              receiver.variant,
              bindings,
              selected,
              refs,
              objectAccess,
              importedTypeRefs,
            ),
          };
        }
      }
      const args = expr.args.map((arg) => rewrite(arg));
      const callee = rewrite(expr.callee);
      return { ...expr, callee, args };
    }
    case "Tuple":
      return {
        ...expr,
        items: expr.items.map((item) => rewrite(item)),
      };
    case "Record":
      return {
        ...expr,
        fields: expr.fields.map((field) => ({
          ...field,
          value: rewrite(field.value),
        })),
      };
    case "JsonObject":
      return {
        ...expr,
        fields: expr.fields.map((field) => ({
          ...field,
          value: rewrite(field.value),
        })),
      };
    case "JsonArray":
      return {
        ...expr,
        items: expr.items.map((item) => rewrite(item)),
      };
    case "FfiBindingCall":
      return {
        ...expr,
        args: expr.args.map((arg) => rewrite(arg)),
      };
    case "Lambda": {
      if (!hostFfiDescendsInto(expr)) return expr;
      const localObjectAccess = new Map(objectAccess);
      rememberObjectParams(expr.params, localObjectAccess, importedTypeRefs);
      rememberUnannotatedParams(expr.params, localObjectAccess);
      return {
        ...expr,
        body: rewriteExprCalls(
          expr.body,
          bindings,
          selected,
          refs,
          localObjectAccess,
          importedTypeRefs,
        ),
      };
    }
    case "If":
      return {
        ...expr,
        cond: rewrite(expr.cond),
        thenExpr: rewrite(expr.thenExpr),
        elseExpr: rewrite(expr.elseExpr),
      };
    case "Match": {
      const value = rewrite(expr.value);
      return {
        ...expr,
        value,
        arms: rewriteMatchArms(
          { ...expr, value },
          bindings,
          selected,
          refs,
          objectAccess,
          importedTypeRefs,
          rewriteExprCalls,
        ),
      };
    }
    case "Panic":
      return {
        ...expr,
        message: rewrite(expr.message),
      };
    case "Block":
      return rewriteBlock(
        expr,
        bindings,
        selected,
        refs,
        objectAccess,
        importedTypeRefs,
        rewriteDeclCalls,
        rewriteExprCalls,
      );
    case "Ascribed":
      return { ...expr, value: rewrite(expr.value) };
    case "Binary":
      return {
        ...expr,
        left: rewrite(expr.left),
        right: rewrite(expr.right),
      };
    case "Unary":
      return {
        ...expr,
        value: rewrite(expr.value),
      };
    case "Pipe":
      return {
        ...expr,
        left: rewrite(expr.left),
        right: rewrite(expr.right),
      };
    default:
      return expr;
  }
}

function assertDottedModuleNamespaceMember(
  name: string,
  refs: Map<string, JsTypeRef>,
  node: Expr["node"],
): void {
  const parts = name.split(".");
  if (parts.length < 2) return;
  assertModuleNamespaceMember(parts[0], parts.slice(1), refs, node);
}

function assertModuleNamespaceMember(
  receiverName: string,
  path: string[],
  refs: Map<string, JsTypeRef>,
  node: Expr["node"],
): void {
  const ref = refs.get(receiverName);
  const specifier = ref?.moduleNamespaceSpecifier;
  const member = path[0];
  if (!ref || !specifier || !member || jsRefHasMemberPath(ref, [member])) return;
  const suggestion = jsRefHasMemberPath(ref, ["default", member])
    ? `; use ${receiverName}.default.${path.join(".")} to access the default export`
    : "";
  throw diagnosticError(
    new Error(`JS module namespace ${specifier} has no export ${member}${suggestion}`),
    node,
    "ffi.unknown-module-member",
  );
}

function commonBindingEffect(variants: FfiVariant[]): "Result" | "Task" | undefined {
  const effects = new Set(variants.map((variant) => callEffect(variant.type)));
  return effects.size === 1 ? effects.values().next().value : undefined;
}

function callEffect(type: FfiVariant["type"]): "Result" | "Task" | undefined {
  const result = type.kind === "TFn" ? type.result : type;
  return result.kind === "TName" && (result.name === "Result" || result.name === "Task")
    ? result.name
    : undefined;
}

function isDottedRecordFieldReceiver(name: string): boolean {
  const parts = unresolvedDottedParts(name);
  return Boolean(parts && activeRecordFields.has(parts.path[0]));
}

function isLocalDottedReceiver(
  name: string,
  objectAccess: Map<string, ObjectAccess>,
): boolean {
  const separator = name.indexOf(".");
  return separator > 0 && objectAccess.has(name.slice(0, separator));
}

/** Name-rooted JS dots enter exactly the same path as explicit pipe members. */
function localDottedMember(
  name: string,
  objectAccess: Map<string, ObjectAccess>,
): { base: string; path: string[] } | undefined {
  const parts = name.split(".");
  if (parts.length < 2) return undefined;
  // `e.field` on a computed receiver reads a record field, as SML's `#field e` does. A JavaScript
  // member of a computed value is spelled `e :> .member`.
  if (isFieldAccessReceiver(parts[0])) return undefined;
  const access = objectAccess.get(parts[0]);
  if (!access) return undefined; // Qualified module/import names keep their existing lookup.
  if (access.kind === "unresolved") {
    // Preserve nominal field-label inference for unknown Workman receivers.
    if (!access.foreign && activeRecordFields.has(parts[1])) return undefined;
  }
  return { base: parts[0], path: parts.slice(1) };
}

function unresolvedDottedParts(name: string): { base: string; path: string[] } | undefined {
  const parts = name.split(".");
  if (parts.length < 2) return undefined;
  const base = parts[0];
  if (!/^[a-z_]/.test(base)) return undefined;
  return { base, path: parts.slice(1) };
}

function rewriteArgsWithVariant(
  args: Expr[],
  variant: FfiVariant,
  bindings: Map<string, FfiBinding>,
  selected: Set<string>,
  refs: Map<string, JsTypeRef>,
  objectAccess: Map<string, ObjectAccess>,
  importedTypeRefs: Map<string, JsTypeRef>,
): Expr[] {
  return args.map((arg, index) => {
    const visibleIndex = variant.receiverType ? index - 1 : index;
    const callbackRefs = visibleIndex >= 0
      ? variant.callbackParamRefs?.find((item) => item.argIndex === visibleIndex)
      : undefined;
    return rewriteExprCalls(
      arg,
      bindings,
      selected,
      refsForCallbackArg(refs, arg, callbackRefs?.params),
      objectAccess,
      importedTypeRefs,
    );
  });
}
