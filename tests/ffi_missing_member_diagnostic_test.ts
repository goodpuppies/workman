import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { checkVirtual, ModuleAnalysisError } from "../src/compiler.ts";
import { formatDiagnostic, FrontendDiagnosticError } from "../src/diagnostics.ts";
import { validateUri } from "../src/lsp/validation.ts";
import { pathToFileUri } from "../src/lsp/uri.ts";

Deno.test("missing Buffer members report their name before return types cause secondary errors", async () => {
  for (
    const [member, expression] of [
      ["writeUInt64LE", "buffer :> .writeUInt64LE(1, 0) :> Result.getOr(0)"],
      ["readUInt64BE", "buffer :> .readUInt64BE(0) :> Result.getOr(0)"],
      ["missingProperty", "buffer :> .missingProperty :> Result.getOr(0)"],
    ]
  ) {
    const source = `from js.module("node:buffer") import { Buffer };
let bad = match(Buffer.alloc(32)) {
  Err(_) => { 0 },
  Ok(buffer) => { if (true) { ${expression} } else { 0 } },
};`;
    const path = `${Deno.cwd()}/missing-buffer-member.wm`;
    const error = await assertRejects(
      () => checkVirtual(path, new Map([[path, source]])),
      ModuleAnalysisError,
    );
    if (!(error.originalError instanceof FrontendDiagnosticError)) throw error.originalError;
    assertEquals(error.originalError.diagnostic.code, "ffi.unknown-member");
    const rendered = formatDiagnostic(error.originalError.diagnostic, path, source);
    assertStringIncludes(rendered, `JavaScript type Buffer<ArrayBuffer> has no member ${member}`);
    assertEquals(rendered.includes("__wm_"), false);
    assertEquals(rendered.includes("can't be both"), false);
    const diagnostics = (await validateUri(pathToFileUri(path), new Map([[path, source]])))
      .flatMap((result) => result.diagnostics);
    assertEquals(diagnostics.some((diagnostic) => diagnostic.code === "ffi.unknown-member"), true);
  }
});

Deno.test("valid Buffer reads and writes remain reflected numeric calls", async () => {
  const source = `from js.module("node:buffer") import { Buffer };
let buffer = Buffer.alloc(32) :> Result.debug;
let written = buffer :> .writeUInt32LE((1:Int64), (0:Int64));
let read = buffer :> .readUInt32BE((0:Int64));`;
  const path = `${Deno.cwd()}/valid-buffer-members.wm`;
  await checkVirtual(path, new Map([[path, source]]));
});

Deno.test("opaque JavaScript receivers retain dynamic member access", async () => {
  const source = `from js.global("JSON") import unsafe { parse: String -> Js.Object };
let dynamic = parse("{}");
let call = dynamic :> .arbitraryMethod();
let property = dynamic :> .arbitraryProperty;`;
  const path = `${Deno.cwd()}/opaque-members.wm`;
  await checkVirtual(path, new Map([[path, source]]));
});
