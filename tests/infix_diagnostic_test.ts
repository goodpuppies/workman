import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { checkSource } from "../src/compiler.ts";
import {
  formatDiagnostic,
  formatDiagnosticDocument,
  formatDiagnosticInspection,
  formatReplDiagnostic,
  FrontendDiagnosticBundleError,
  FrontendDiagnosticError,
} from "../src/diagnostics.ts";
import { pathToFileUri } from "../src/lsp/uri.ts";
import { validateUri } from "../src/lsp/validation.ts";

Deno.test("infix type conflicts identify the expression symmetrically in either operand order", async () => {
  for (const operator of ["-", "+", "<"]) {
    for (const operands of [["integer", "real"], ["real", "integer"]]) {
      const expression = operands.join(` ${operator} `);
      const source = `let integer: Int64 = 10;
let real: Real64 = 1.5;
let bad = ${expression};`;
      const error = await assertRejects(() => checkSource(source), FrontendDiagnosticError);
      const { primary, failure } = error.diagnostic;
      assertEquals(failure.frame.rule, "InferBinary.OperatorOperands");
      assertEquals(primary.kind, "source");
      if (primary.kind === "source") {
        assertEquals(source.slice(primary.span.start, primary.span.end), expression);
      }
      const rendered = formatDiagnostic(error.diagnostic, "infix.wm", source);
      assertStringIncludes(rendered, `type error: ${expression} can't be both:`);
      assertStringIncludes(rendered, "expression: Int64.Int");
      assertStringIncludes(rendered, "expression: Real64.Real");
      assertStringIncludes(rendered, "infix.wm:1:");
      assertStringIncludes(rendered, "infix.wm:2:");
      const inspection = formatDiagnosticInspection(error.diagnostic, "infix.wm", source);
      assertEquals(inspection.includes("expected:"), false);
      assertEquals(inspection.includes("actual:"), false);
      assertStringIncludes(error.message, "type collision");
      assertStringIncludes(
        formatReplDiagnostic(error.diagnostic, "infix.wm", source),
        "conflicts with",
      );
    }
  }
});

Deno.test("infix breakdowns pair immediate subexpressions with their own types", async () => {
  const previousColumns = Deno.env.get("COLUMNS");
  try {
    for (
      const [expression, left, leftType, right, rightType] of [
        ["offset + 12 + size", "offset + 12", "Int64.Int", "size", "Int32.Int"],
        ["size + 12 + offset", "size + 12", "Int32.Int", "offset", "Int64.Int"],
        ["offset + 12 * size", "offset", "Int64.Int", "12 * size", "Int32.Int"],
        ["(offset + 12) + size", "offset + 12", "Int64.Int", "size", "Int32.Int"],
        ["offset +\n  12 +\n  size", "offset + 12", "Int64.Int", "size", "Int32.Int"],
      ]
    ) {
      const source = `let offset: Int64 = 10;
let size: Int32 = 3;
let next = ${expression};`;
      const error = await assertRejects(() => checkSource(source), FrontendDiagnosticError);
      for (const width of [40, 120]) {
        Deno.env.set("COLUMNS", String(width));
        const rendered = formatDiagnostic(error.diagnostic, "chain.wm", source);
        const breakdown = rendered.split("-- Operands")[1]?.split("-- Origins")[0];
        assertStringIncludes(breakdown, `${left}: ${leftType}`);
        assertStringIncludes(breakdown, `${right}: ${rightType}`);
        assertEquals(breakdown.trim().split("\n").every((line) => line.length <= width), true);
        const document = formatDiagnosticDocument(error.diagnostic, "chain.wm", source);
        assertEquals(
          document.lines.some((line) =>
            line.spans.some((span) => span.role === "type" && span.text === leftType)
          ),
          true,
        );
      }
      const inspection = formatDiagnosticInspection(error.diagnostic, "chain.wm", source);
      assertStringIncludes(inspection, `${left}: ${leftType}`);
      assertStringIncludes(inspection, `${right}: ${rightType}`);
    }
  } finally {
    if (previousColumns === undefined) Deno.env.delete("COLUMNS");
    else Deno.env.set("COLUMNS", previousColumns);
  }
});

Deno.test("deferred FFI infix conflicts retain both operand origins and the shared expression", async () => {
  for (const expression of ["integer - rounded", "rounded - integer"]) {
    const source = `from js.global("Math") import { floor };
let integer: Int64 = 10;
let rounded = floor(1.5) :> Result.getOr(0);
let bad = ${expression};`;
    const bundle = await assertRejects(() => checkSource(source), FrontendDiagnosticBundleError);
    if (!(bundle.primary instanceof FrontendDiagnosticError)) throw bundle.primary;
    assertEquals(bundle.diagnostics, []);
    const diagnostic = bundle.primary.diagnostic;
    assertEquals(diagnostic.primary.kind, "source");
    if (diagnostic.primary.kind === "source") {
      assertEquals(
        source.slice(diagnostic.primary.span.start, diagnostic.primary.span.end),
        expression,
      );
    }
    const rendered = formatDiagnostic(diagnostic, "ffi-infix.wm", source);
    assertStringIncludes(rendered, `type error: ${expression} can't be both:`);
    assertStringIncludes(rendered, "ffi-infix.wm:2:");
    assertStringIncludes(rendered, "ffi-infix.wm:3:");
    assertStringIncludes(rendered, "expression: Int64.Int");
    assertStringIncludes(rendered, "JS call floor success value: Real64.Real");
    const inspection = formatDiagnosticInspection(diagnostic, "ffi-infix.wm", source);
    assertEquals(inspection.includes("expected:"), false);
    assertEquals(inspection.includes("actual:"), false);
  }
});

Deno.test("operator-specific type restrictions retain their signature origin", async () => {
  const source = "let value: Int64 = 10; let bad = value / value;";
  const error = await assertRejects(() => checkSource(source), FrontendDiagnosticError);
  const rendered = formatDiagnostic(error.diagnostic, "division.wm", source);
  assertStringIncludes(rendered, "type error: value / value can't be both:");
  assertStringIncludes(rendered, "operator /");
  assertStringIncludes(rendered, "Int64.Int");
  assertStringIncludes(rendered, "Real64.Real");
});

Deno.test("matching integer operands explain the real division restriction", async () => {
  const previousColumns = Deno.env.get("COLUMNS");
  try {
    for (const type of ["Int32", "Int64", "Word64.Word"]) {
      const source = `let columns: ${type} = 10;
let width: ${type} = 2;
let height: ${type} = 3;
let bad = columns * height / (width * height);`;
      const error = await assertRejects(() => checkSource(source), FrontendDiagnosticError);
      for (const width of [40, 120]) {
        Deno.env.set("COLUMNS", String(width));
        const rendered = formatDiagnostic(error.diagnostic, "division.wm", source);
        const operands = rendered.split("-- Operands")[1]?.split("-- Origins")[0];
        assertStringIncludes(
          operands.replace(/\s+/g, " "),
          "operator / requires: Real64.Real or Real32.Real",
        );
        const numericType = type.includes(".") ? type : `${type}.Int`;
        assertStringIncludes(operands, `columns * height: ${numericType}`);
        assertStringIncludes(operands, `width * height: ${numericType}`);
        assertEquals(operands.trim().split("\n").every((line) => line.length <= width), true);
      }
      const inspection = formatDiagnosticInspection(error.diagnostic, "division.wm", source);
      assertStringIncludes(inspection, "operator / requires: Real64.Real or Real32.Real");
    }
    for (const type of ["Real32.Real", "Real64.Real"]) {
      await checkSource(`let value: ${type} = 10; let quotient = value / value;`);
    }
  } finally {
    if (previousColumns === undefined) Deno.env.delete("COLUMNS");
    else Deno.env.set("COLUMNS", previousColumns);
  }
});

Deno.test("later constraints preserve the enclosing infix expression through linked FFI variables", async () => {
  for (
    const expression of [
      "index - (floor(index / stride) :> Result.getOr(0)) * stride",
      "(floor(index / stride) :> Result.getOr(0)) * stride - index",
    ]
  ) {
    const source = `from js.global("Math") import { floor };
let take = (value: Int64) => { value };
let compute = (index, stride) => {
  let column = ${expression};
  take(index); column
};
let bad = compute(10, 2);`;
    const error = await assertRejects(() => checkSource(source), FrontendDiagnosticBundleError);
    if (!(error.primary instanceof FrontendDiagnosticError)) throw error.primary;
    const diagnostic = error.primary.diagnostic;
    assertEquals(diagnostic.primary.kind, "source");
    if (diagnostic.primary.kind === "source") {
      assertEquals(
        source.slice(diagnostic.primary.span.start, diagnostic.primary.span.end),
        expression,
      );
    }
    assertEquals(diagnostic.failure.frame.subject, "operator -");
    const rendered = formatDiagnostic(diagnostic, "linked.wm", source);
    assertStringIncludes(rendered, "parameter value: Int64.Int");
    assertStringIncludes(rendered, "JS call floor success value: Real64.Real");
  }
});

Deno.test("LSP infix diagnostics highlight the shared expression and relate both origins", async () => {
  const directory = await Deno.makeTempDir();
  try {
    const path = `${directory}/infix.wm`;
    const uri = pathToFileUri(path);
    await Deno.writeTextFile(path, "");
    for (const expression of ["integer - real", "real - integer"]) {
      const source = `let integer: Int64 = 10;
let real: Real64 = 1.5;
let bad = ${expression};`;
      const results = await validateUri(uri, new Map([[path, source]]));
      const errors = results.find((result) => result.uri === uri)!.diagnostics.filter((item) =>
        item.severity === 1
      );
      assertEquals(errors.length, 1);
      assertEquals(errors[0].range, {
        start: { line: 2, character: 10 },
        end: { line: 2, character: 10 + expression.length },
      });
      const relatedLines = new Set(
        errors[0].relatedInformation?.filter((item) => item.location.uri === uri).map((item) =>
          item.location.range.start.line
        ),
      );
      assertEquals(relatedLines.has(0), true);
      assertEquals(relatedLines.has(1), true);
    }
  } finally {
    await Deno.remove(directory, { recursive: true });
  }
});
