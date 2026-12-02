import {
  type Checker,
  IndexKind,
  ObjectFlags,
  type Signature,
  type TupleType,
  type Type,
  type TypeReference,
} from "tsrs/sync";
import type { CallExpression, Expression, SignatureDeclaration } from "tsrs/ast";
import { isArrowFunction } from "tsrs/ast/is";
import type { TypeExpr } from "../../ast.ts";
import { type JsCallArgHint } from "./type_refs.ts";
import { typeExprFromTsType } from "./type_mapping.ts";
import { resolveSignatureDeclaration, typeOfSymbol } from "./host.ts";
import { tsTypeFromTypeExpr } from "./ts_type_expr.ts";
import { fn, name } from "../type_expr.ts";

export function functionTypeFromCall(
  checker: Checker,
  call: CallExpression,
  signature: Signature,
  args: JsCallArgHint[],
): TypeExpr | undefined {
  const signatureParams = signature.getParameters();
  const declaration = resolveSignatureDeclaration(signature);
  let invalidArguments = false;
  const params = call.arguments.map((arg, index) => {
    const lastParameterIndex = signatureParams.length - 1;
    const hasRestParameter = lastParameterIndex >= 0 &&
      !!declaration?.parameters[lastParameterIndex]?.dotDotDotToken;
    const signatureParamIndex = hasRestParameter && index > lastParameterIndex
      ? lastParameterIndex
      : index;
    const symbolType = signatureParams[signatureParamIndex]
      ? typeOfSymbol(checker, signatureParams[signatureParamIndex])
      : undefined;
    const reflectedParamType = symbolType
      ? suppliedParameterType(checker, symbolType, declaration, signatureParamIndex, index)
      : undefined;
    if (
      reflectedParamType &&
      !checker.isTypeAssignableTo(checker.getTypeAtLocation(arg), reflectedParamType)
    ) {
      invalidArguments = true;
    }
    if (args[index]?.kind === "function") {
      const callback = syntheticCallbackTypeFromArg(checker, arg, args[index]);
      const declared = reflectedParamType &&
        typeExprFromTsType(checker, reflectedParamType, "param");
      if (
        callback.kind === "TFn" && declared?.kind === "TFn" &&
        declared.result.kind === "TName" && declared.result.name === "Real64.Real"
      ) {
        return { ...callback, result: declared.result };
      }
      return callback;
    }
    if (args[index]?.kind === "string") return name("String");
    if (args[index]?.kind === "number") return name("Real64.Real");
    if (args[index]?.kind === "ref") {
      // A reference supplies its WM representation, not a narrower JS number contract.
      // Keep number parameters broad so the boundary adapter can choose the conversion.
      const declared = reflectedParamType &&
        typeExprFromTsType(checker, reflectedParamType, "param");
      if (declared?.kind === "TName" && declared.name === "Real64.Real") return declared;
      return args[index].type ??
        typeExprFromTsType(checker, checker.getTypeAtLocation(arg), "param") ??
        name("Js.Value");
    }
    const mapped = reflectedParamType
      ? typeExprFromTsType(checker, reflectedParamType, "param") ?? name("Js.Value")
      : name("Js.Value");
    return stripSuppliedOptionalParam(mapped, declaration, index);
  });
  if (invalidArguments) return undefined;
  const result = typeExprFromTsType(checker, checker.getTypeAtLocation(call));
  if (!result) return undefined;
  return fn(params, result);
}

function suppliedParameterType(
  checker: Checker,
  type: Type,
  declaration: SignatureDeclaration | undefined,
  declarationIndex: number,
  argumentIndex: number,
): Type {
  const parameter = declaration?.parameters[declarationIndex];
  if (!parameter?.dotDotDotToken) return type;
  if (type.isTypeReference()) {
    const target = type.getTarget() as TupleType | undefined;
    if (target && target.objectFlags & ObjectFlags.Tuple) {
      const elements = checker.getTypeArguments(type as TypeReference);
      return elements[argumentIndex - declarationIndex] ?? type;
    }
  }
  return checker.getIndexTypeOfType(type, IndexKind.Number) ?? type;
}

function syntheticCallbackTypeFromArg(
  checker: Checker,
  arg: Expression,
  hint: Extract<JsCallArgHint, { kind: "function" }>,
): TypeExpr {
  if (!isArrowFunction(arg)) {
    return fn([name("Js.Value")], hint.resultType ?? name("Js.Value"));
  }
  return fn(
    arg.parameters.map((param, index) =>
      hint.paramTypes?.[index] ??
        // Callback inputs arrive from JS; retain their nominal receiver evidence.
        // Outgoing parameter mapping deliberately erases some assignable shapes.
        typeExprFromTsType(checker, checker.getTypeAtLocation(param), "result") ??
        name("Js.Value")
    ),
    hint.resultType ??
      typeExprFromTsType(checker, checker.getTypeAtLocation(arg.body), "result") ??
      name("Js.Value"),
  );
}

function stripSuppliedOptionalParam(
  type: TypeExpr,
  declaration: SignatureDeclaration | undefined,
  index: number,
): TypeExpr {
  const param = declaration?.parameters[index];
  const optional = !!param?.questionToken || !!param?.initializer;
  if (!optional || type.kind !== "TName" || type.name !== "Option" || type.args.length !== 1) {
    return type;
  }
  return type.args[0];
}

export function functionArgExpr(
  index: number,
  hint: Extract<JsCallArgHint, { kind: "function" }>,
): string {
  const params = Array.from(
    { length: hint.arity },
    (_, paramIndex) =>
      `__wm_cb_${index}_${paramIndex}${
        hint.paramTypes?.[paramIndex] ? `: ${tsTypeFromTypeExpr(hint.paramTypes[paramIndex])}` : ""
      }`,
  );
  return `(${params.join(", ")}) => __wm_cb_return_${index}`;
}
