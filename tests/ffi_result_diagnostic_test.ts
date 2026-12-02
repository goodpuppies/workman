import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { checkSource, checkVirtual, ModuleAnalysisError } from "../src/compiler.ts";
import {
  formatDiagnostic,
  FrontendDiagnosticBundleError,
  FrontendDiagnosticError,
} from "../src/diagnostics.ts";

Deno.test("reflected numeric result conflicts report their origin instead of unresolved cascades", async () => {
  for (const unsafe of [false, true]) {
    const source = `from js.global("Math") import ${unsafe ? "unsafe " : ""}{ floor };
let take = (value: Int64) => { value };
let rounded = floor(1.5)${unsafe ? "" : " :> Result.getOr(0)"};
let reader = (value) => { rounded + value };
let forward = (value) => { reader(value) };
let bad = take(forward(0));`;
    const path = `${Deno.cwd()}/ffi-numeric-result.wm`;
    const bundle = await assertRejects(() => checkSource(source), FrontendDiagnosticBundleError);
    const moduleError = await assertRejects(
      () => checkVirtual(path, new Map([[path, source]])),
      ModuleAnalysisError,
    );
    // Both entry points should keep the actual reflection conflict and suppress
    // downstream placeholders left unresolved because reflection stopped early.
    assertEquals(bundle.diagnostics, []);
    assertEquals(moduleError.diagnostics, []);
    for (const error of [bundle.primary, moduleError.originalError]) {
      if (!(error instanceof FrontendDiagnosticError)) throw error;
      const diagnostic = error.diagnostic;
      assertEquals(diagnostic.failure.frame.rule, "Ffi.ReflectedResult");
      const rendered = formatDiagnostic(diagnostic, path, source);
      assertStringIncludes(rendered, "Int64.Int");
      assertStringIncludes(rendered, "Real64.Real");
      assertStringIncludes(
        rendered,
        `JS call floor ${unsafe ? "return type" : "success value"}: Real64.Real`,
      );
      assertStringIncludes(rendered, "parameter value: Int64.Int");
      assertStringIncludes(rendered, "ffi-numeric-result.wm:3:15");
      assertStringIncludes(rendered, "ffi-numeric-result.wm:2:13");
      assertEquals(rendered.includes("ffi.unresolved"), false);
      assertEquals(rendered.includes("?ffi#"), false);
    }
  }
});

Deno.test("reflected primitive result conflicts retain nonnumeric requirements", async () => {
  const source = `from js.global("Math") import { floor };
let rounded = floor(1.5) :> Result.debug;
let bad = rounded ++ "!";`;
  const error = await assertRejects(() => checkSource(source), FrontendDiagnosticBundleError);
  assertEquals(error.diagnostics, []);
  if (!(error.primary instanceof FrontendDiagnosticError)) throw error.primary;
  const rendered = formatDiagnostic(error.primary.diagnostic, "floor.wm", source);
  assertStringIncludes(rendered, "String");
  assertStringIncludes(rendered, "JS call floor success value: Real64.Real");
  assertEquals(rendered.includes("ffi.unresolved"), false);
});

Deno.test("undecided JS numeric helper arguments default at their parameter", async () => {
  for (
    const [member, args] of [
      ["readUInt8", "index"],
      ["readUInt16BE", "index"],
      ["writeUInt8", "0, index"],
      ["readUIntLE", "index, 1"],
    ]
  ) {
    const source = `from js.module("node:buffer") import { Buffer };
let buffer = Buffer.from("abcdefghijklmnop") :> Result.debug;
let byte = (index) => {
  buffer :> .${member}(${args}) :> Result.debug :> Int64.fromReal64 :> Result.debug
};
let chunkIs = (offset) => { byte(offset + 4) == 73 };
let offset: Int64 = 0;
let bad = chunkIs(offset);`;
    const path = `${Deno.cwd()}/ffi-argument-origin.wm`;
    const error = await assertRejects(
      () => checkVirtual(path, new Map([[path, source]])),
      ModuleAnalysisError,
    );
    const primary = error.originalError;
    if (!(primary instanceof FrontendDiagnosticError)) throw primary;
    const diagnostic = primary.diagnostic;
    const requirement = diagnostic.support.entries.find((entry) =>
      entry.kind === "claim" && entry.claim.kind === "has-type" &&
      entry.claim.subject === "parameter index"
    );
    assertEquals(requirement?.kind, "claim", formatDiagnostic(diagnostic, "buffer.wm", source));
    if (requirement?.kind !== "claim" || requirement.origin.kind !== "source") {
      throw new Error("missing argument requirement source");
    }
    assertEquals(source.slice(requirement.origin.span.start, requirement.origin.span.end), "index");
    const rendered = formatDiagnostic(diagnostic, "buffer.wm", source);
    assertStringIncludes(rendered, "parameter index: Real64.Real");
    assertEquals(rendered.includes("__ffi_"), false);
  }
});

Deno.test("recursive arithmetic retains the parameter that established its operand type", async () => {
  for (const step of ["targetIndex + 1", "targetIndex - 1", "targetIndex * 2"]) {
    const source = `from js.module("node:buffer") import { Buffer };
let buffer = Buffer.from("abcdefghijklmnop") :> Result.debug;
let writeByte = (index) => { buffer :> .writeUInt8(0, index) :> Result.debug };
let rec blit = (targetIndex, count: Int64) => {
  if (count <= 0) { 0 } else {
    let _ = writeByte(targetIndex);
    blit(${step}, count - 1)
  }
};
let copy = (targetOffset) => {
  let _ = blit(targetOffset, 1);
  targetOffset + Int64.fromInt32(1)
};`;
    const path = `${Deno.cwd()}/ffi-recursive-origin.wm`;
    const error = await assertRejects(
      () => checkVirtual(path, new Map([[path, source]])),
      ModuleAnalysisError,
    );
    if (!(error.originalError instanceof FrontendDiagnosticError)) throw error.originalError;
    const diagnostic = error.originalError.diagnostic;
    const rendered = formatDiagnostic(diagnostic, path, source);
    assertStringIncludes(rendered, "targetOffset: Real64.Real");
    const origins = rendered.split("-- Origins")[1];
    assertStringIncludes(origins, "parameter index: Real64.Real");
    const requirement = diagnostic.support.entries.find((entry) =>
      entry.kind === "claim" && entry.claim.kind === "has-type" &&
      entry.claim.subject === "parameter index"
    );
    if (requirement?.kind !== "claim" || requirement.origin.kind !== "source") {
      throw new Error("missing recursive argument requirement source");
    }
    assertEquals(source.slice(requirement.origin.span.start, requirement.origin.span.end), "index");
  }
});
