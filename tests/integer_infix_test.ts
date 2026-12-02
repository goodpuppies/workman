import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { checkSource, compile } from "../src/compiler.ts";
import { expectBinding } from "./type_helpers.ts";
import { formatFrontendV2Source } from "../src/frontend_v2_formatter.ts";
import {
  formatDiagnostic,
  formatDiagnosticInspection,
  FrontendDiagnosticError,
} from "../src/diagnostics.ts";

async function execute(source: string) {
  const path = await Deno.makeTempFile({ suffix: ".mjs" });
  try {
    await Deno.writeTextFile(path, await compile(source));
    const result = await new Deno.Command(Deno.execPath(), { args: ["run", "--no-config", path] })
      .output();
    return {
      code: result.code,
      stdout: new TextDecoder().decode(result.stdout).trim(),
      stderr: new TextDecoder().decode(result.stderr),
    };
  } finally {
    await Deno.remove(path);
  }
}

Deno.test("div and mod infer integer widths and default to Int32", async () => {
  const result = await checkSource(`let quotient = 7 div 3; let remainder = 7 mod 3;
let wide = (value:Int64) => { value div 3 + value mod 3 };
let helper = (a,b) => { a div b };`);
  for (const name of ["quotient", "remainder"]) {
    expectBinding(result.env, name, { type: "Int32.Int", vars: 0 });
  }
  expectBinding(result.env, "wide", { type: "Int64.Int -> Int64.Int", vars: 0 });
  expectBinding(result.env, "helper", { type: "(Int32.Int, Int32.Int) -> Int32.Int", vars: 0 });
  for (
    const type of ["Int32", "Int64", "Word8.Word", "Word16.Word", "Word32.Word", "Word64.Word"]
  ) {
    await checkSource(`let a:${type}=7; let quotient = a div 3; let remainder = a mod 3;`);
  }
  for (const type of ["Real32.Real", "Real64.Real"]) {
    for (const op of ["div", "mod"]) {
      await assertRejects(() => checkSource(`let a:${type}=7; let bad=a ${op} a;`));
    }
  }
  await assertRejects(() => checkSource("let a:Int64=7;let b:Int32=3;let bad=a div b;"));
});

Deno.test("word operators have multiplicative precedence left associativity and identifier boundaries", async () => {
  const result = await execute(`let divide = (x) => { x };
let model = (x) => { x };
let div = (a,b) => { Int32.div(a,b) };
let mod = (a,b) => { Int32.mod(a,b) };
let main = () => {
  print(2 + 7 mod 4 * 3);
  print(24 div 4 div 2);
  print(24 div (4 div 2));
  print(21 :> divide div 2);
  print(divide(7) mod model(3));
  print(div(7,3) + mod(7,3));
};`);
  assertEquals(result.code, 0, result.stderr);
  assertEquals(result.stdout, "11\n3\n12\n10\n1\n3");
});

Deno.test("formatting preserves integer word operators", async () => {
  const source = "let value:Int64=25; let quotient=value div 4;let remainder=value mod 4;";
  const formatted = await formatFrontendV2Source(source);
  assertStringIncludes(formatted, "value div 4");
  assertStringIncludes(formatted, "value mod 4");
  await checkSource(formatted);
});

Deno.test("signed division rounds down and modulus follows the divisor at both widths", async () => {
  for (const type of ["Int32", "Int64"]) {
    const result = await execute(`let main=()=>{
      let a:${type} = -7; let b:${type} = 3;
      print(a div b); print(a mod b);
      print((-a) div (-b)); print((-a) mod (-b));
      print(a div (-b)); print(a mod (-b));
      print((a div b) * b + a mod b == a);
      print(a % b);
    };`);
    assertEquals(result.code, 0, result.stderr);
    assertEquals(result.stdout, "-3\n2\n-3\n-2\n2\n-1\ntrue\n-1");
  }
});

Deno.test("word division and lifted wide operators preserve exact values", async () => {
  const result = await execute(`let main=()=>{
    let a:Word64.Word=18446744073709551615;
    print(a div 2); print(a mod 2);
    let b:Int64=9007199254740993;
    print(b div 2); print(b mod 2);
    print((Ok(a) div 1) :> Result.debug);
    print((Ok(b) mod 2) :> Result.debug);
    let c:Word32.Word=4294967295;
    print((Ok(c) div 1) :> Result.debug);
  };`);
  assertEquals(result.code, 0, result.stderr);
  assertEquals(
    result.stdout,
    "9223372036854775807\n1\n4503599627370496\n1\n18446744073709551615\n1\n4294967295",
  );
});

Deno.test("integer infix division detects zero divisors and signed quotient overflow", async () => {
  for (
    const type of ["Int32", "Int64", "Word8.Word", "Word16.Word", "Word32.Word", "Word64.Word"]
  ) {
    for (const op of ["div", "mod"]) {
      const result = await execute(`let main=()=>{let value:${type}=7; print(value ${op} 0);};`);
      assertEquals(result.code === 0, false);
      assertStringIncludes(result.stderr, "division by zero");
    }
  }
  for (const [type, min] of [["Int32", "-2147483648"], ["Int64", "-9223372036854775808"]]) {
    const result = await execute(
      `let main=()=>{let value:${type}=${min}; print(value div (-1));};`,
    );
    assertEquals(result.code === 0, false);
    assertStringIncludes(result.stderr, "overflow");
  }
});

Deno.test("disjoint numeric overload classes report real versus integer requirements", async () => {
  const previousColumns = Deno.env.get("COLUMNS");
  try {
    for (const op of ["div", "mod"]) {
      for (
        const expression of [`(x + 0.5) * width ${op} columns`, `columns ${op} ((x + 0.5) * width)`]
      ) {
        const source = `let sample = (x, width, columns) => { ${expression} };`;
        const error = await assertRejects(() => checkSource(source), FrontendDiagnosticError);
        assertEquals(error.diagnostic.code, "type.mismatch");
        assertEquals(error.diagnostic.failure.frame.rule, "InferBinary.OperatorOperands");
        for (const width of [40, 120]) {
          Deno.env.set("COLUMNS", String(width));
          const rendered = formatDiagnostic(error.diagnostic, "sampling.wm", source);
          const normalized = rendered.replace(/\s+/g, " ");
          assertStringIncludes(normalized, `operator ${op} requires: Int32.Int or Word8.Word`);
          assertStringIncludes(normalized, "Real64.Real or Real32.Real");
          assertStringIncludes(normalized, "Int64.Int");
          assertEquals(rendered.includes("incompatible numeric overload constraints"), false);
        }
        const inspection = formatDiagnosticInspection(error.diagnostic, "sampling.wm", source);
        assertStringIncludes(inspection, "Real64.Real or Real32.Real");
        assertStringIncludes(inspection, `operator ${op} requires:`);
      }
    }
  } finally {
    if (previousColumns === undefined) Deno.env.delete("COLUMNS");
    else Deno.env.set("COLUMNS", previousColumns);
  }
});
