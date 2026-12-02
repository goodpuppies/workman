import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import {
  analyzeFile,
  checkSource,
  checkVirtual,
  compile,
  compileLibraryVirtual,
} from "../src/compiler.ts";
import { formatFrontendV2Source } from "../src/frontend_v2_formatter.ts";
import { moduleId } from "../src/module_id.ts";
import { ParseError } from "../src/parser.ts";
import { parseCompilerModule } from "../src/compiler_frontend.ts";
import { expectBinding } from "./type_helpers.ts";

Deno.test("compiler frontend modes execute the v2 simple-let subset", async () => {
  const frontendV2ModuleUrl = await buildFrontendV2();
  const source = "let x = 1;\nlet ok = true;";
  const defaultResult = await checkSource(source);
  const packagedV2Result = await checkSource(source, { frontend: "v2" });
  const v2Result = await checkSource(source, { frontend: "v2", frontendV2ModuleUrl });

  expectBinding(defaultResult.env, "x", { type: "Int32.Int", vars: 0 });
  expectBinding(packagedV2Result.env, "x", { type: "Int32.Int", vars: 0 });
  expectBinding(v2Result.env, "x", { type: "Int32.Int", vars: 0 });
  expectBinding(v2Result.env, "ok", { type: "Bool", vars: 0 });
  assertStringIncludes(await compile(source, { frontend: "v2", frontendV2ModuleUrl }), "const x_");
});

Deno.test("compiler v2 rejection preserves generated failure location and grammar context", async () => {
  const frontendV2ModuleUrl = await buildFrontendV2();
  const error = await assertRejects(
    () =>
      checkSource("let Ctor(Var(x)) = value;", {
        frontend: "v2",
        frontendV2ModuleUrl,
      }),
    ParseError,
    "Expected ) while parsing LetPattern.",
  );
  assertEquals(error.span, { line: 1, col: 9, start: 9, end: 10 });
});

Deno.test("named match prefixes with no first arm header explain the anonymous braces escape", async () => {
  for (
    const source of [
      '(a,b) :> (match (a,b)=>print("meow"),_=>Panic("X"));',
      "let f = match(x) => x + 1;",
      "let f = match(a, b,) => 0;",
      "let f = match /* parameters */ (a, b) /* arrow */ => print(1);",
      "let f = match (a,\n b) =>\n print(1);",
    ]
  ) {
    const error = await assertRejects(() => parseCompilerModule(source), ParseError);
    assertStringIncludes(error.message, "Expected a match arm (`pattern => body`)");
    assertStringIncludes(error.message, "`match (names) =>` declares named parameters");
    assertStringIncludes(error.message, "put braces around the arms");
    assertStringIncludes(error.message, "match { (a, b) => expression, _ => fallback }");
    assertEquals(error.source, source);
  }
  const source = '(a,b) :> (match (a,b)=>print("meow"),_=>Panic("X"));';
  const error = await assertRejects(() => parseCompilerModule(source), ParseError);
  assertEquals(error.span, { line: 1, col: 28, start: 28, end: 29 });
  // The suggested explicit form parses and typechecks without changing the
  // interpretation of the reserved named prefix.
  await checkSource(`let (a,b) = (1,2);
    (a,b) :> match { (a,b) => print("meow"), _ => Panic("X") };`);
});

Deno.test("match braces hint does not replace errors in arm bodies or unrelated syntax", async () => {
  for (
    const source of [
      "let f = match(x) => _ => ;",
      "let f = match(x) => { _ => ; };",
      "let f = match(x) { _ => ; };",
      "let f = match(a, b) => _ => 0; let broken = ;",
      'let text = "match(a,b)=>print(1)"; let broken = ;',
      "-- match(a,b)=>print(1)\nlet broken = ;",
      "let f = match (a, b +) => 0;",
    ]
  ) {
    const error = await assertRejects(() => parseCompilerModule(source), ParseError);
    assertEquals(error.message.includes("put braces around the arms"), false, source);
  }
});

Deno.test("compiler v2 mode typechecks simple calls", async () => {
  const frontendV2ModuleUrl = await buildFrontendV2();
  const source = "let logged = print(1);\nlet printed = print(true);";
  const result = await checkSource(source, { frontend: "v2", frontendV2ModuleUrl });

  expectBinding(result.env, "logged", { type: "Void!", vars: 0 });
  expectBinding(result.env, "printed", { type: "Void!", vars: 0 });
});

Deno.test("compiler v2 treats question marks as contextually typed holes", async () => {
  const frontendV2ModuleUrl = await buildFrontendV2();
  const source = "let answer: Real64.Real = ?;";
  const result = await checkSource(source, { frontend: "v2", frontendV2ModuleUrl });

  expectBinding(result.env, "answer", { type: "Real64.Real", vars: 0 });
  assertEquals(await formatFrontendV2Source(source), source);
  assertStringIncludes(
    await compile(source, { frontend: "v2", frontendV2ModuleUrl }),
    '__wm_fail("TypedHole", "error[type.typed-hole <source>:1:26]: typed hole; expected type: Real64.Real',
  );
});

Deno.test("compiler v2 mode projects basic arithmetic with precedence", async () => {
  const frontendV2ModuleUrl = await buildFrontendV2();
  const source = [
    "let sum = 1+1;",
    "let precedence = 1 + 2 * 3;",
    "let grouped = (1 + 2) * 3;",
    "let negative = -(2 + 3);",
  ].join("\n");
  const result = await checkSource(source, { frontend: "v2", frontendV2ModuleUrl });

  expectBinding(result.env, "sum", { type: "Int32.Int", vars: 0 });
  expectBinding(result.env, "precedence", { type: "Int32.Int", vars: 0 });
  expectBinding(result.env, "grouped", { type: "Int32.Int", vars: 0 });
  expectBinding(result.env, "negative", { type: "Int32.Int", vars: 0 });
});

Deno.test("compiler v2 preserves and elaborates mutual type declaration groups", async () => {
  const frontendV2ModuleUrl = await buildFrontendV2();
  const source = "type Even = EvenZero | EvenSucc<Odd> and Odd = | OddSucc<Even>;\n" +
    "let value = EvenSucc(OddSucc(EvenZero));";
  const result = await checkSource(source, { frontend: "v2", frontendV2ModuleUrl });

  expectBinding(result.env, "EvenSucc", { type: "Odd -> Even", vars: 0 });
  expectBinding(result.env, "OddSucc", { type: "Even -> Odd", vars: 0 });
  expectBinding(result.env, "value", { type: "Even", vars: 0 });
  assertEquals(await formatFrontendV2Source(source), source);
});

Deno.test("compiler v2 supports typed JavaScript-style string interpolation", async () => {
  const frontendV2ModuleUrl = await buildFrontendV2();
  const source = [
    'let name = "Ada";',
    "let greeting = `Hello, ${name}!`;",
    "let escaped = `\\${name}`;",
  ].join("\n");
  const result = await checkSource(source, { frontend: "v2", frontendV2ModuleUrl });

  expectBinding(result.env, "greeting", { type: "String", vars: 0 });
  expectBinding(result.env, "escaped", { type: "String", vars: 0 });
  assertEquals(await formatFrontendV2Source(source), source);
  const javaScript = await compile(source, { frontend: "v2", frontendV2ModuleUrl });
  assertStringIncludes(javaScript, '(("" + "Hello, ") + __wm_basis_Text.of(name_0))');
  assertStringIncludes(javaScript, 'const escaped_2 = "${name}";');
});

Deno.test("compiler v2 supports comma-separated match subjects without a nested tuple", async () => {
  const frontendV2ModuleUrl = await buildFrontendV2();
  const source = "let selected = match(1, true) { (Var(number), Var(flag)) => { flag } };";
  const result = await checkSource(source, { frontend: "v2", frontendV2ModuleUrl });

  expectBinding(result.env, "selected", { type: "Bool", vars: 0 });
  assertEquals(
    await formatFrontendV2Source(source),
    "let selected = match(1, true) {\n  (Var(number), Var(flag)) => {\n    flag\n  }\n};",
  );
  assertEquals(
    await formatFrontendV2Source(
      "let selected = match((1, true)) { (Var(number), Var(flag)) => { flag } };",
    ),
    "let selected = match(1, true) {\n  (Var(number), Var(flag)) => {\n    flag\n  }\n};",
  );
});

Deno.test("compiler v2 mode typechecks independent bindings after a recovered semicolon", async () => {
  const frontendV2ModuleUrl = await buildFrontendV2();
  const source = "let x = 1\nlet ok = true;";

  assertEquals(await formatFrontendV2Source(source), source);
  assertEquals(
    await formatFrontendV2Source(source, "<input>", true),
    "let x = 1;\nlet ok = true;",
  );
  const result = await checkSource(source, { frontend: "v2", frontendV2ModuleUrl });

  expectBinding(result.env, "x", { type: "Int32.Int", vars: 0 });
  expectBinding(result.env, "ok", { type: "Bool", vars: 0 });
});

Deno.test("compiler v2 mode resolves imports from virtual source overrides", async () => {
  const frontendV2ModuleUrl = await buildFrontendV2();
  const results = await checkVirtual(
    "/main.wm",
    new Map([
      ["/main.wm", 'from "./lib.wm" import { value };\nlet x = value;'],
      ["/lib.wm", "let value = 1;"],
    ]),
    { frontend: "v2", frontendV2ModuleUrl },
  );

  expectBinding(results.get("/main.wm")!.env, "x", { type: "Int32.Int", vars: 0 });
});

Deno.test("compiler v2 mode resolves imports from disk", async () => {
  const frontendV2ModuleUrl = await buildFrontendV2();
  const dir = await Deno.makeTempDir();
  const main = dir + "/main.wm";
  const lib = dir + "/lib.wm";
  await Deno.writeTextFile(main, 'from "./lib.wm" import { value };\nlet x = value;');
  await Deno.writeTextFile(lib, "let value = 1;");

  const analysis = await analyzeFile(main, { frontend: "v2", frontendV2ModuleUrl });

  expectBinding(analysis.results.get(moduleId(await Deno.realPath(main)))!.env, "x", {
    type: "Int32.Int",
    vars: 0,
  });
});

Deno.test("compiler v2 mode resolves imports from source overrides", async () => {
  const frontendV2ModuleUrl = await buildFrontendV2();
  const analysis = await analyzeFile("/main.wm", {
    frontend: "v2",
    frontendV2ModuleUrl,
    sourceOverrides: new Map([
      ["/main.wm", 'from "./lib.wm" import { value };\nlet x = value;'],
      ["/lib.wm", "let value = true;"],
    ]),
  });

  expectBinding(analysis.results.get(moduleId("/main.wm"))!.env, "x", { type: "Bool", vars: 0 });
});

Deno.test("compiler v2 mode resolves named import aliases", async () => {
  const frontendV2ModuleUrl = await buildFrontendV2();
  const analysis = await analyzeFile("/main.wm", {
    frontend: "v2",
    frontendV2ModuleUrl,
    sourceOverrides: new Map([
      ["/main.wm", 'from "./lib.wm" import { value as alias };\nlet x = alias;'],
      ["/lib.wm", "let value = 1;"],
    ]),
  });

  expectBinding(analysis.results.get(moduleId("/main.wm"))!.env, "x", { type: "Int32.Int", vars: 0 });
});

Deno.test("compiler v2 checks named import aliases through a custom artifact", async () => {
  const frontendV2ModuleUrl = await buildFrontendV2();
  const analysis = await analyzeFile("/main.wm", {
    frontend: "v2",
    frontendV2ModuleUrl,
    sourceOverrides: new Map([
      ["/main.wm", 'from "./lib.wm" import { value as alias };\nlet x = alias;'],
      ["/lib.wm", "let value = true;"],
    ]),
  });

  expectBinding(analysis.results.get(moduleId("/main.wm"))!.env, "x", { type: "Bool", vars: 0 });
});

Deno.test("compiler v2 mode typechecks namespace values and tuple expressions", async () => {
  const frontendV2ModuleUrl = await buildFrontendV2();
  const analysis = await analyzeFile("/main.wm", {
    frontend: "v2",
    frontendV2ModuleUrl,
    sourceOverrides: new Map([
      [
        "/main.wm",
        'from "./lib.wm" import * as Lib;\nlet pair = (Lib.value, true);',
      ],
      ["/lib.wm", "let value = 1;"],
    ]),
  });

  expectBinding(analysis.results.get(moduleId("/main.wm"))!.env, "pair", {
    type: "(Int32.Int, Bool)",
    vars: 0,
  });
});

Deno.test("compiler v2 checks namespace tuples through a custom artifact", async () => {
  const frontendV2ModuleUrl = await buildFrontendV2();
  const analysis = await analyzeFile("/main.wm", {
    frontend: "v2",
    frontendV2ModuleUrl,
    sourceOverrides: new Map([
      [
        "/main.wm",
        'from "./lib.wm" import * as Lib;\nlet pair = (Lib.value, true);',
      ],
      ["/lib.wm", "let value = 1;"],
    ]),
  });

  expectBinding(analysis.results.get(moduleId("/main.wm"))!.env, "pair", {
    type: "(Int32.Int, Bool)",
    vars: 0,
  });
});

Deno.test("compiler v2 checks open imports through a custom artifact", async () => {
  const frontendV2ModuleUrl = await buildFrontendV2();
  const analysis = await analyzeFile("/main.wm", {
    frontend: "v2",
    frontendV2ModuleUrl,
    sourceOverrides: new Map([
      ["/main.wm", 'from "./lib.wm" import *;\nlet pair = (value, true);'],
      ["/lib.wm", "let value = 1;"],
    ]),
  });

  expectBinding(analysis.results.get(moduleId("/main.wm"))!.env, "pair", {
    type: "(Int32.Int, Bool)",
    vars: 0,
  });
});

Deno.test("compiler v2 mode projects simple lambdas, blocks, and whitespace application", async () => {
  const frontendV2ModuleUrl = await buildFrontendV2();
  const source = 'let printer = (x) => { print x };\nlet main = () => { printer "ok" }';
  const result = await checkSource(source, { frontend: "v2", frontendV2ModuleUrl });

  expectBinding(result.env, "printer", { type: "'a -> Void!", vars: 1 });
  expectBinding(result.env, "main", { type: "Void -> Void!", vars: 0 });
});

Deno.test("compiler v2 checks lambda return annotations", async () => {
  const frontendV2ModuleUrl = await buildFrontendV2();
  const source = "let init: Void -> Bool = (): Bool => { true }: Bool;";
  const result = await checkSource(source, { frontend: "v2", frontendV2ModuleUrl });

  expectBinding(result.env, "init", { type: "Void -> Bool", vars: 0 });
});

Deno.test("compiler v2 checks simple lambdas and whitespace application", async () => {
  const frontendV2ModuleUrl = await buildFrontendV2();
  const source = 'let printer = (x) => { print x };\nlet main = () => { printer "ok" };';
  const result = await checkSource(source, { frontend: "v2", frontendV2ModuleUrl });

  expectBinding(result.env, "printer", { type: "'a -> Void!", vars: 1 });
  expectBinding(result.env, "main", { type: "Void -> Void!", vars: 0 });
});

Deno.test("compiler v2 mode calls an imported namespace function after virtual termination", async () => {
  const frontendV2ModuleUrl = await buildFrontendV2();
  const analysis = await analyzeFile("/main.wm", {
    frontend: "v2",
    frontendV2ModuleUrl,
    sourceOverrides: new Map([
      [
        "/main.wm",
        'from "./lib.wm" import * as Lib;\nlet main = () => { Lib.printer "x" }',
      ],
      ["/lib.wm", "let printer = (x) => { print x };"],
    ]),
  });

  expectBinding(analysis.results.get(moduleId("/main.wm"))!.env, "main", {
    type: "Void -> Void!",
    vars: 0,
  });
});

Deno.test("compiler v2 mode lowers typed lambdas through a structurally missing block mate", async () => {
  const frontendV2ModuleUrl = await buildFrontendV2();
  const analysis = await analyzeFile("/main.wm", {
    frontend: "v2",
    frontendV2ModuleUrl,
    sourceOverrides: new Map([
      [
        "/main.wm",
        'from "./lib.wm" import * as Lib\n\nlet main = (x: String) => {\n  Lib.printer x',
      ],
      ["/lib.wm", "let printer = (x) => { print x };"],
    ]),
  });

  expectBinding(analysis.results.get(moduleId("/main.wm"))!.env, "main", {
    type: "String -> Void!",
    vars: 0,
  });
});

async function buildFrontendV2(): Promise<URL> {
  return new URL("../src/generated/frontend_v2_parser.js", import.meta.url);
}

Deno.test("compiler v2 backports hexadecimal integers and exponent notation", async () => {
  const source = "/* SubsetML numeric spellings */\n" +
    "let hex = 0xDEAD;\nlet negative = -0x2a;\nlet real = 3e-7;\nlet fraction = 3.32E+5;";
  const result = await checkSource(source);
  for (const name of ["hex", "negative"]) {
    expectBinding(result.env, name, { type: "Int32.Int", vars: 0 });
  }
  for (const name of ["real", "fraction"]) {
    expectBinding(result.env, name, { type: "Real64.Real", vars: 0 });
  }
  const javaScript = await compile(source);
  assertStringIncludes(javaScript, "57005");
  assertStringIncludes(javaScript, "42");
  assertStringIncludes(javaScript, "3e-7");
  assertStringIncludes(javaScript, "332000");
});

Deno.test("compiler v2 supports distinct character expressions and patterns", async () => {
  const source = String.raw`
    let emoji: Char = '\u{1F600}';
    let newline = '\n';
    let same = emoji == '\u{1F600}';
    let matched = match(emoji) { '\u{1F600}' => { true }, _ => { false } };
    let 'a' = 'a';
    let take = ('a') => { 'b' };
    let taken = take('a');
  `;
  const checked = await checkSource(source);
  expectBinding(checked.env, "emoji", { type: "Char", vars: 0 });
  expectBinding(checked.env, "newline", { type: "Char", vars: 0 });
  expectBinding(checked.env, "take", { type: "Char -> Char", vars: 0 });
  const js = await compileLibraryVirtual("/chars.wm", new Map([["/chars.wm", source]]));
  const module = await import(`data:text/javascript,${encodeURIComponent(js)}`);
  assertEquals([module.emoji, module.newline, module.same, module.matched, module.taken], [
    "😀",
    "\n",
    true,
    true,
    "b",
  ]);
  for (
    const invalid of [
      `let bad: String = 'a';`,
      `let bad: Char = "a";`,
      `let bad = match("a") { 'a' => { true }, _ => { false } };`,
      `let 'a' = "a";`,
    ]
  ) {
    await assertRejects(() => checkSource(invalid), Error, "type mismatch");
  }
  await assertRejects(() => checkSource(`let bad = 'a' == "a";`), Error, "type collision");
});

Deno.test("compiler v2 preserves primed names in locals, records, constructors and imports", async () => {
  const files = new Map([
    [
      "/lib.wm",
      String.raw`
      type T' = | C'<Char>;
      let value' = 'a';
      let make' = C'('b');
    `,
    ],
    [
      "/main.wm",
      String.raw`
      from "./lib.wm" import * as Lib';
      from "./lib.wm" import { value' as alias' };
      let x' = alias';
      let x'' = Lib'.value';
      let x_prime = 'z';
      let let' = 'l';
      record Box' = { field': Char };
      let box' = Box'{ field' = x' };
      let projected = box'.field';
      let picked = match(box') { .{ field' = Var(value') } => { value' } };
      let ctor = match(Lib'.make') { Lib'.C'(value') => { value' } };
      let pinned = match(x') { Lib'.value' => { true }, _ => { false } };
    `,
    ],
  ]);
  const js = await compileLibraryVirtual("/main.wm", files);
  const module = await import(`data:text/javascript,${encodeURIComponent(js)}`);
  assertEquals([
    module["x'"],
    module["x''"],
    module.x_prime,
    module["let'"],
    module.projected,
    module.picked,
    module.ctor,
    module.pinned,
  ], ["a", "a", "z", "l", "a", "a", "b", true]);
  assertEquals(module["box'"]["field'"], "a");
});
