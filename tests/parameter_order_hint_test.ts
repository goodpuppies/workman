import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { checkSource } from "../src/compiler.ts";
import {
  formatDiagnostic,
  formatDiagnosticDocument,
  formatDiagnosticInspection,
  FrontendDiagnosticBundleError,
  FrontendDiagnosticError,
} from "../src/diagnostics.ts";

const ranked = `record Ranked<T> = { priority: Int64, value: T };
let ranked = [Ranked(3, "a")];\n`;
const wrongCallback =
  "(value, item) => { if (item.priority > value) { item.priority } else { value } }";

function orderNotes(error: FrontendDiagnosticError) {
  return error.diagnostic.support.entries.filter((entry) =>
    entry.kind === "note" && entry.id.startsWith("callback-parameter-order-")
  );
}

Deno.test("reversed fold callback hints use type evidence and render at narrow widths", async () => {
  const previousColumns = Deno.env.get("COLUMNS");
  try {
    for (
      const call of [
        `List.foldLeft(ranked, 0, ${wrongCallback})`,
        `List.foldRight(ranked, 0, ${wrongCallback})`,
        `ranked :> List.foldLeft(0, ${wrongCallback})`,
      ]
    ) {
      const source = ranked + `let bad = ${call};`;
      const error = await assertRejects(() => checkSource(source), FrontendDiagnosticError);
      assertEquals(error.diagnostic.failure.frame.rule, "InferBinary.OperatorOperands");
      assertEquals(orderNotes(error).length, 1);
      const primary = error.diagnostic.primary;
      assertEquals(primary.kind, "source");
      if (primary.kind === "source") {
        assertEquals(primary.span.start, source.indexOf(" > value") + " > ".length);
      }
      for (const columns of [40, 120]) {
        Deno.env.set("COLUMNS", String(columns));
        const rendered = formatDiagnostic(error.diagnostic, "fold.wm", source);
        assertStringIncludes(rendered, "Hint: Possible parameter order issue:");
        assertStringIncludes(rendered, "passes (Ranked<String>, number) to this callback");
        assertStringIncludes(rendered, "Did you mean (item, value) => ...?");
        const document = formatDiagnosticDocument(error.diagnostic, "fold.wm", source);
        assertEquals(
          document.lines.some((line) =>
            line.spans.some((span) => span.role === "hint" && span.text.includes("parameter order"))
          ),
          true,
        );
      }
      assertStringIncludes(
        formatDiagnosticInspection(error.diagnostic, "fold.wm", source),
        "Possible parameter order issue:",
      );
    }
  } finally {
    if (previousColumns === undefined) Deno.env.delete("COLUMNS");
    else Deno.env.set("COLUMNS", previousColumns);
  }
});

Deno.test("parameter order hints support custom APIs and arbitrary binder names", async () => {
  const source = `record Entry = { priority: Int64 };
let apply = (number, entry, use) => { use(number, entry) };
let bad = apply(0, Entry(3), (a, b) => { if (a.priority > b) { a.priority } else { b } });`;
  const error = await assertRejects(() => checkSource(source), FrontendDiagnosticError);
  const rendered = formatDiagnostic(error.diagnostic, "custom.wm", source);
  assertStringIncludes(rendered, "apply passes (number, Entry) to this callback");
  assertStringIncludes(rendered, "Did you mean (b, a) => ...?");
});

Deno.test("parameter order hints suppress ambiguous and incompatible swaps", async () => {
  for (
    const source of [
      // Neither parameter's declared record has this field.
      ranked +
      `let bad = List.foldLeft(ranked, 0, ${wrongCallback.replaceAll("priority", "missing")});`,
      // The accumulator's concrete type is incompatible with the record field even after a swap.
      ranked + `let bad = List.foldLeft(ranked, (0: Int32), ${wrongCallback});`,
      // Both parameters are records, so there is no distinct numeric role to swap with.
      ranked + `let bad = List.foldLeft(ranked, Ranked(0, "b"), ${wrongCallback});`,
      // A numeric operation on a record alone is not evidence that the callback is reversed.
      ranked + 'let bad = List.foldLeft(ranked, 0, (value, item) => { "bad" + value });',
      // A shadowing local is not the callback's parameter.
      ranked + `let bad = List.foldLeft(ranked, 0, (value, item) => {
      let item = (x) => { x };
      if (item.priority > value) { 0 } else { 0 }
    });`,
    ]
  ) {
    const error = await assertRejects(() => checkSource(source));
    const diagnostics = error instanceof FrontendDiagnosticBundleError
      ? error.diagnostics
      : error instanceof FrontendDiagnosticError
      ? [error.diagnostic]
      : undefined;
    if (!diagnostics) throw error;
    for (const diagnostic of diagnostics) {
      assertEquals(
        diagnostic.support.entries.some((entry) =>
          entry.id.startsWith("callback-parameter-order-")
        ),
        false,
        source,
      );
      assertEquals(
        formatDiagnostic(diagnostic, "negative.wm", source).includes("parameter order issue"),
        false,
      );
    }
  }
});

Deno.test("nested callbacks do not attribute an inner reversal to a shadowed outer binder", async () => {
  const source = ranked + `let bad = List.foldLeft(ranked, 0, (value, item) => {
    List.foldLeft(ranked, 0, ${wrongCallback})
  });`;
  const error = await assertRejects(() => checkSource(source), FrontendDiagnosticError);
  assertEquals(orderNotes(error).length, 1);
});

Deno.test("the suggested callback order typechecks without changing inference", async () => {
  await checkSource(
    ranked + `let maximum = List.foldLeft(ranked, 0,
    (item, value) => { if (item.priority > value) { item.priority } else { value } });`,
  );
});
