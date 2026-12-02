import { assertEquals, assertStringIncludes } from "@std/assert";
import { emitRecognizer } from "../scripts/generate_frontend_v2_recognizer.ts";
import { topLevelPhraseEnd, topLevelPhraseRanges } from "../src/top_level_phrases.ts";
import { recognizeGrammar } from "../tooling/frontend-v2/generator/recognizer.ts";
import { parseWorkmanGrammar } from "../scripts/frontend_v2_grammar_ir.ts";
import { parseCompilerModule as parse } from "../src/compiler_frontend.ts";
import { decodeSurfaceProgram } from "../src/frontend_v2_surface_loader.ts";
import { surfaceProgramToModule } from "../src/frontend_v2_surface_semantic.ts";
import { normalizeFrontendSemanticAst } from "../src/frontend_v2_compare.ts";
import {
  surfaceConstructorCount,
  surfaceRuleCoverage,
} from "../tooling/frontend-v2/generator/surface_schema.ts";
import {
  frontendV2SemanticGolden,
  hashFrontendSemanticWithSpans,
  repositoryWmPath,
  semanticGoldenFiles,
} from "./frontend_v2_semantic_golden.ts";

const grammarPath = new URL("../src/grammar.peggy", import.meta.url);
const grammar = parseWorkmanGrammar(
  await Deno.readTextFile(grammarPath),
  "src/grammar.peggy",
);
const generatedDirectory = new URL("../tooling/frontend-v2/generated/", import.meta.url);

type WorkmanList<T> =
  | Readonly<{ name: "Nil" }>
  | Readonly<{ name: "Cons"; a0: T; a1: WorkmanList<T> }>;

type SurfaceRecoveryMark = Readonly<{
  id: number;
  anchor: number;
  expectedText: string;
  rule: string;
  repairClass: Readonly<{ name: "AutoFix" | "RecoveryOnly" }>;
}>;

type SurfaceParseFailure = Readonly<{
  offset: number;
  expected: string;
  rule: string;
}>;

const packagedSurfaceParser = await import(
  new URL("../src/generated/frontend_v2_parser.js", import.meta.url).href
) as {
  formatSurfaceSource(source: string): {
    name: "Some" | "None";
    a0: string;
  };
  formatSurfaceSourceFix(source: string): {
    name: "Some" | "None";
    a0: string;
  };
  parseSurfaceProgram(source: string): {
    name: "Some" | "None";
    a0: { marks: WorkmanList<SurfaceRecoveryMark> };
  };
  parseSurfaceFailure(source: string): {
    name: "Some" | "None";
    a0: SurfaceParseFailure;
  };
};

const surfaceParser = {
  ...packagedSurfaceParser,
  parsesSurfaceSyntax: (source: string) =>
    packagedSurfaceParser.parseSurfaceProgram(source).name === "Some",
};
const compiledProbe = {
  recognizeCompiled: surfaceParser.parsesSurfaceSyntax,
  parseCompiledCapture: (source: string) => surfaceParser.parseSurfaceProgram(source),
};

Deno.test("frontend-v2 generated WM recognizer files are reproducible and bounded", async () => {
  const expected = await emitRecognizer(grammar);
  const actualNames: string[] = [];
  for await (const entry of Deno.readDir(generatedDirectory)) {
    if (entry.isFile) actualNames.push(entry.name);
  }
  assertEquals(actualNames.sort(), [...expected.keys()].sort());
  for (const [name, source] of expected) {
    assertEquals(await Deno.readTextFile(new URL(name, generatedDirectory)), source, name);
    // The rules are one recursive group, so they share a module; every other file stays small.
    if (name.endsWith(".wm") && name !== "compiled_probe_rules.wm") {
      assertEquals(source.split("\n").length <= 500, true, name);
    }
  }
});

Deno.test("frontend-v2 formatting Surface schema classifies the complete grammar", () => {
  assertEquals(surfaceRuleCoverage(grammar), {
    classified: 181,
    missing: [],
    unknown: [],
    duplicates: [],
    missingBuilders: [],
    unknownConstructors: [],
  });
  assertEquals(surfaceConstructorCount() >= 70, true);
});

Deno.test("frontend-v2 lowers supported semantics from the generated Surface tree", async () => {
  const sources = [
    'from "./lib.wm" import { value as alias };\nlet x: Real64.Real = alias;',
    "let sum = 1 + 2 * 3;\nlet pair = (sum, true);",
    'let printer = (x: String) => { print x };\nlet main = () => { printer "ok" };',
    "let record = .{ x = 1, y, ..base };\nlet named = Point{ x = 1 };",
    'let list = [1, 2, ..tail];\nlet json = JSON{ x: 1, "y": true };',
    "let field = source :> .value;\nlet called = source :> .method(1);\nlet piped = x :> f;",
    "let picked = match(value) { Some(x) => { x }, None => { 0 }, };",
    "let head = match(items) { [x, ..xs] => { x }, [] => { 0 }, };",
    "type Pair<t> = (t, t);\ntype Option<t> = | None | Some<t>;",
    "record Point<t> = { x: t, y: t };",
    "private let helper = 1;\nprivate let rec f = (x) => { g(x) } and g = (x) => { x };",
    "private type Hidden = | Secret<Int32.Int> and Other = | OtherSecret;\nprivate record Point = { x: Int32.Int };",
    "let shader = () => { @gpu; 1 };",
    "let choose = match(left, right) => { (true, x) => { x }, (_, y) => { y }, };",
    "let choose = value :> match { true => { 1 }, false => { 0 }, } :> next;",
    'from js.global import unsafe { Date };\nfrom js.module("pkg") import type { Item: Js.Value };',
    'from js.worker("./worker.ts") import * as Worker;',
    "let taskPair = |first, second|;\nlet resultPair = Result |first, second|;",
  ];
  for (const source of sources) {
    const surface = decodeSurfaceProgram(surfaceParser.parseSurfaceProgram(source));
    if (!surface) {
      throw new Error(`generated Surface parser rejected parity-valid source: ${source}`);
    }
    const projected = surfaceProgramToModule(surface, source);
    assertEquals(projected.diagnostics, [], source);
    assertEquals(
      normalizeFrontendSemanticAst(projected.module),
      normalizeFrontendSemanticAst(await parse(source)),
      source,
    );
  }
});

Deno.test("frontend-v2 generated WM parser matches the semantic golden for every example", async () => {
  const root = new URL("../examples/", import.meta.url);
  const checked: string[] = [];
  let formatted = 0;
  for await (const path of wmFiles(root)) {
    const source = await Deno.readTextFile(path);
    const relative = repositoryWmPath(path);
    const expectedHash = frontendV2SemanticGolden.files[relative];
    if (expectedHash === undefined) throw new Error(`missing semantic golden for ${relative}`);
    const accepted = expectedHash !== null;
    assertEquals(compiledProbe.recognizeCompiled(source), accepted, relative);
    assertEquals(compiledProbe.parseCompiledCapture(source).name, accepted ? "Some" : "None");
    assertEquals(surfaceParser.parsesSurfaceSyntax(source), accepted, relative);
    const rawSurface = surfaceParser.parseSurfaceProgram(source);
    assertEquals(rawSurface.name, accepted ? "Some" : "None", relative);
    let sourceModule: Awaited<ReturnType<typeof parse>> | undefined;
    if (expectedHash !== null) {
      const surface = decodeSurfaceProgram(rawSurface);
      if (!surface) throw new Error(`missing generated Surface tree for ${relative}`);
      const semantic = surfaceProgramToModule(surface, source);
      assertEquals(semantic.diagnostics, [], relative);
      assertEquals(
        await hashFrontendSemanticWithSpans(semantic.module),
        expectedHash,
        relative,
      );
      sourceModule = semantic.module;
    }
    const first = surfaceParser.formatSurfaceSource(source);
    assertEquals(first.name, accepted ? "Some" : "None", relative);
    if (first.name === "Some") {
      const formattedModule = await parse(first.a0);
      assertEquals(
        normalizeFrontendSemanticAst(formattedModule),
        normalizeFrontendSemanticAst(sourceModule),
        relative,
      );
      const second = surfaceParser.formatSurfaceSource(first.a0);
      assertEquals(second.name, "Some", relative);
      assertEquals(second.a0, first.a0, relative);
      formatted += 1;
    }
    checked.push(relative);
  }
  const expectedExamples = Object.keys(frontendV2SemanticGolden.files)
    .filter((path) => path.startsWith("examples/"))
    .sort();
  assertEquals(checked.sort(), expectedExamples);
  assertEquals(
    formatted,
    expectedExamples.filter((path) => frontendV2SemanticGolden.files[path] !== null).length,
  );
});

Deno.test("frontend-v2 parses a deeply nested generated matcher module without overflowing", async () => {
  const path = new URL(
    "../tooling/frontend-v2/generated/compiled_probe_rules.wm",
    import.meta.url,
  );
  const source = await Deno.readTextFile(path);
  assertEquals(surfaceParser.parseSurfaceProgram(source).name, "Some");
});

Deno.test("frontend-v2 parses a long binary chain without matcher stack overflow", () => {
  const tags = [
    7,
    9,
    10,
    11,
    12,
    65541,
    65543,
    65544,
    65545,
    65546,
    65547,
    65548,
    131084,
  ];
  const condition = tags.map((tag) => `value == ${tag}`).join(" || ");
  const source = `let isTag = (value: Real64.Real) => { ${condition} };`;
  assertEquals(surfaceParser.parseSurfaceProgram(source).name, "Some");
});

Deno.test("frontend-v2 generated Surface semantics match the repository golden", async () => {
  const roots = [
    ["std", new URL("../std/", import.meta.url)],
    ["examples", new URL("../examples/", import.meta.url)],
    ["tooling", new URL("../tooling/", import.meta.url)],
  ] as const;
  const checked: string[] = [];
  const rejected: string[] = [];
  for (const [rootName, root] of roots) {
    let rootChecked = 0;
    for await (const path of wmFiles(root)) {
      const source = await Deno.readTextFile(path);
      const relative = repositoryWmPath(path);
      const expectedHash = frontendV2SemanticGolden.files[relative];
      if (expectedHash === undefined) throw new Error(`missing semantic golden for ${relative}`);
      if (expectedHash === null) rejected.push(relative);
      let rawSurface: ReturnType<typeof surfaceParser.parseSurfaceProgram>;
      try {
        rawSurface = surfaceParser.parseSurfaceProgram(source);
      } catch (error) {
        throw new Error(`generated Surface parser crashed for ${relative}`, { cause: error });
      }
      assertEquals(rawSurface.name, expectedHash === null ? "None" : "Some", relative);
      if (expectedHash !== null) {
        const surface = decodeSurfaceProgram(rawSurface);
        if (!surface) throw new Error(`missing generated Surface tree for ${relative}`);
        const semantic = surfaceProgramToModule(surface, source);
        assertEquals(semantic.diagnostics, [], relative);
        assertEquals(
          await hashFrontendSemanticWithSpans(semantic.module),
          expectedHash,
          relative,
        );
      } else {
        const failure = surfaceParser.parseSurfaceFailure(source);
        assertEquals(failure.name, "Some", relative);
        if (failure.name === "Some") {
          assertEquals(
            failure.a0.offset >= 0 && failure.a0.offset <= source.length,
            true,
            relative,
          );
          assertEquals(failure.a0.expected.length > 0, true, relative);
          assertEquals(failure.a0.rule.length > 0, true, relative);
        }
      }
      checked.push(relative);
      rootChecked += 1;
    }
    assertEquals(rootChecked > 0, true, `${rootName} corpus is empty`);
  }
  assertEquals(
    rejected.sort(),
    [],
  );
  assertEquals(checked.sort(), Object.keys(frontendV2SemanticGolden.files).sort());
});

Deno.test("frontend-v2 preserves authored content in the completed formatting slice", async () => {
  for (
    const relative of [
      "../examples/factorial.wm",
      "../examples/exercises/math.wm",
      "../examples/raylib/orbital/color.wm",
    ]
  ) {
    const source = await Deno.readTextFile(new URL(relative, import.meta.url));
    const formatted = surfaceParser.formatSurfaceSource(source);
    assertEquals(formatted.name, "Some", relative);
    assertEquals(
      normalizeFrontendSemanticAst(await parse(formatted.a0)),
      normalizeFrontendSemanticAst(await parse(source)),
      relative,
    );
  }
});

Deno.test("frontend-v2 preserves and canonicalizes both no-prelude directive spellings", async () => {
  for (
    const [source, directive] of [
      ["-- @no-prelude\nlet answer=42;", "-- @no-prelude"],
      ["\r\n  // @no-prelude \t\r\nlet answer=42;", "// @no-prelude"],
    ] as const
  ) {
    const expected = `${directive}\nlet answer = 42;`;
    const normal = surfaceParser.formatSurfaceSource(source);
    const fixed = surfaceParser.formatSurfaceSourceFix(source);
    assertEquals(normal.name, "Some", source);
    assertEquals(normal.a0, expected, source);
    assertEquals(fixed.name, "Some", source);
    assertEquals(fixed.a0, expected, source);

    const formattedModule = await parse(expected);
    assertEquals(formattedModule.prelude, "none", source);
    assertEquals(
      normalizeFrontendSemanticAst(formattedModule),
      normalizeFrontendSemanticAst(await parse(source)),
      source,
    );

    const normalAgain = surfaceParser.formatSurfaceSource(expected);
    const fixedAgain = surfaceParser.formatSurfaceSourceFix(expected);
    assertEquals(normalAgain.name, "Some", source);
    assertEquals(normalAgain.a0, expected, source);
    assertEquals(fixedAgain.name, "Some", source);
    assertEquals(fixedAgain.a0, expected, source);
  }

  const missingSemicolon = "// @no-prelude\nlet answer=42";
  const normal = surfaceParser.formatSurfaceSource(missingSemicolon);
  const fixed = surfaceParser.formatSurfaceSourceFix(missingSemicolon);
  assertEquals(normal.name, "Some");
  assertEquals(normal.a0, "// @no-prelude\nlet answer = 42");
  assertEquals(fixed.name, "Some");
  assertEquals(fixed.a0, "// @no-prelude\nlet answer = 42;");
  if (fixed.name === "Some") {
    assertEquals((await parse(fixed.a0)).prelude, "none");
  }
});

Deno.test("frontend-v2 marks a committed missing semicolon and fixes only in fix mode", () => {
  const source = "let answer = 42";
  const normal = surfaceParser.formatSurfaceSource(source);
  const fixed = surfaceParser.formatSurfaceSourceFix(source);
  assertEquals(normal.name, "Some");
  assertEquals(normal.a0, source);
  assertEquals(fixed.name, "Some");
  assertEquals(fixed.a0, "let answer = 42;");
  const parsed = surfaceParser.parseSurfaceProgram(source);
  assertEquals(parsed.name, "Some");
  assertEquals(
    parsed.name === "Some" ? recoveryMarkSummary(parsed.a0.marks) : [],
    [[1, 15, ";", "TopPhrase:semicolon", "AutoFix"]],
  );
});

Deno.test("frontend-v2 reports a farthest generated failure for rejected syntax", () => {
  const invalid = surfaceParser.parseSurfaceFailure("let Ctor(Var(x)) = value;");
  assertEquals(invalid.name, "Some");
  assertEquals(invalid.name === "Some" ? invalid.a0 : undefined, {
    offset: 9,
    expected: ")",
    rule: "LetPattern",
  });
  assertEquals(surfaceParser.parseSurfaceFailure("let x = 1;").name, "None");
});

Deno.test("frontend-v2 distinguishes qualified pinned values from constructors in patterns", () => {
  const pinned = "let f = (x) => { match(x, x) { (Value, Char.classSpace) => { void } } };";
  const constructor = "let f = (x) => { match(x) { Token.Token(value) => { value } } };";

  assertEquals(surfaceParser.parseSurfaceProgram(pinned).name, "Some");
  assertEquals(surfaceParser.parseSurfaceFailure(pinned).name, "None");
  assertEquals(surfaceParser.parseSurfaceProgram(constructor).name, "Some");
});

Deno.test("frontend-v2 does not repair a missing expression as an empty block", () => {
  const source = "let value =;";
  assertEquals(surfaceParser.parseSurfaceProgram(source).name, "None");
  assertEquals(surfaceParser.formatSurfaceSourceFix(source).name, "None");
  const failure = surfaceParser.parseSurfaceFailure(source);
  assertEquals(failure.name, "Some");
  assertEquals(failure.name === "Some" ? failure.a0 : undefined, {
    offset: 11,
    expected: "an expression",
    rule: "Expr",
  });
});

Deno.test("frontend-v2 expression lambda recovery marks only the missing phrase semicolon", async () => {
  const source = 'let main=()=>print "hello world"';
  const normal = surfaceParser.formatSurfaceSource(source);
  const fixed = surfaceParser.formatSurfaceSourceFix(source);
  assertEquals(normal.name, "Some");
  assertEquals(normal.a0, 'let main = () => print "hello world"');
  assertEquals(fixed.name, "Some");
  assertEquals(fixed.a0, 'let main = () => print "hello world";');
  const parsed = surfaceParser.parseSurfaceProgram(source);
  assertEquals(parsed.name, "Some");
  assertEquals(
    parsed.name === "Some" ? recoveryMarkSummary(parsed.a0.marks) : [],
    [
      [1, 32, ";", "TopPhrase:semicolon", "AutoFix"],
    ],
  );
  if (fixed.name === "Some") {
    await parse(fixed.a0);
    const second = surfaceParser.formatSurfaceSourceFix(fixed.a0);
    assertEquals(second.name, "Some");
    assertEquals(second.a0, fixed.a0);
    const fixedProgram = surfaceParser.parseSurfaceProgram(fixed.a0);
    assertEquals(fixedProgram.name, "Some");
    assertEquals(
      fixedProgram.name === "Some" ? recoveryMarkSummary(fixedProgram.a0.marks) : [],
      [],
    );
  }
});

Deno.test("frontend-v2 marks a committed missing closing block brace", () => {
  const source = "let answer = { 42";
  const fixed = surfaceParser.formatSurfaceSourceFix(source);
  assertEquals(fixed.name, "Some");
  assertEquals(fixed.a0, "let answer = {\n  42\n};");
  const parsed = surfaceParser.parseSurfaceProgram(source);
  assertEquals(parsed.name, "Some");
  assertEquals(
    parsed.name === "Some" ? recoveryMarkSummary(parsed.a0.marks) : [],
    [
      [1, 17, "}", "Block:close-brace", "AutoFix"],
      [2, 17, ";", "TopPhrase:semicolon", "AutoFix"],
    ],
  );
});

Deno.test("frontend-v2 marks an unambiguous missing block-declaration semicolon", async () => {
  const source = "let x = { let y = 1 let z = 2; z };";
  const normal = surfaceParser.formatSurfaceSource(source);
  const fixed = surfaceParser.formatSurfaceSourceFix(source);
  assertEquals(normal.name, "Some");
  assertEquals(
    normal.a0,
    "let x = {\n  let y = 1\n  let z = 2;\n  z\n};",
  );
  assertEquals(fixed.name, "Some");
  assertEquals(
    fixed.a0,
    "let x = {\n  let y = 1;\n  let z = 2;\n  z\n};",
  );
  const parsed = surfaceParser.parseSurfaceProgram(source);
  assertEquals(parsed.name, "Some");
  assertEquals(
    parsed.name === "Some" ? recoveryMarkSummary(parsed.a0.marks) : [],
    [[1, 20, ";", "SemiToken:semicolon", "AutoFix"]],
  );
  if (fixed.name === "Some") await parse(fixed.a0);
});

Deno.test("frontend-v2 generated brace annotations repair committed grammar families", async () => {
  for (
    const [source, expected] of [
      ["record Point = x: Real64.Real }", "record Point = { x: Real64.Real };"],
      ["record Point = { x: Real64.Real", "record Point = { x: Real64.Real };"],
      ['from "./x.wm" import a }', 'from "./x.wm" import { a };'],
      ["let x = JSON answer: 42 };", "let x = JSON{ answer: 42 };"],
      ["let x = JSON { answer: 42;", "let x = JSON{ answer: 42 };"],
      [
        "let x = if (true) 1 } else { 2 };",
        "let x = if (true) {\n  1\n} else {\n  2\n};",
      ],
    ] as const
  ) {
    const fixed = surfaceParser.formatSurfaceSourceFix(source);
    assertEquals(fixed.name, "Some", source);
    assertEquals(fixed.a0, expected, source);
    await parse(expected);
    const parsed = surfaceParser.parseSurfaceProgram(source);
    assertEquals(parsed.name, "Some", source);
    const marks = parsed.name === "Some" ? recoveryMarkSummary(parsed.a0.marks) : [];
    assertEquals(marks.length > 0, true, source);
    assertEquals(
      marks.every((mark) => [";", "{", "}"].includes(mark[2])),
      true,
      source,
    );
  }
});

Deno.test("frontend-v2 constructs and canonically renders the type-declaration slice", () => {
  const source = "type Int_list=Empty|ICons<Real64.Real,Int_list>;\n" +
    "type List<T>=Nil|Cons<T,List<T>>;\n" +
    "type Ordering=Less|Equal|Greater;\n" +
    "let rec answer:Real64.Real=42;";
  const expected = "type Int_list = Empty | ICons<Real64.Real, Int_list>;\n" +
    "type List<T> = Nil | Cons<T, List<T>>;\n" +
    "type Ordering = Less | Equal | Greater;\n" +
    "let rec answer: Real64.Real = 42;";
  const first = surfaceParser.formatSurfaceSource(source);
  assertEquals(first.name, "Some");
  assertEquals(first.a0, expected);
  const second = surfaceParser.formatSurfaceSource(first.a0);
  assertEquals(second.name, "Some");
  assertEquals(second.a0, expected);
});

Deno.test("frontend-v2 formats the coordinated function-type arrow grammar", async () => {
  const source = [
    "let unary:Real64.Real->String=f;",
    "let tupled:(Real64.Real,String)->Bool=f;",
    "let chained:Real64.Real->String->Bool=f;",
    "let higher:(Real64.Real->String)->Bool=f;",
    "let nullary:Void->Bool=f;",
  ].join("");
  const expected = [
    "let unary: Real64.Real -> String = f;",
    "let tupled: (Real64.Real, String) -> Bool = f;",
    "let chained: Real64.Real -> String -> Bool = f;",
    "let higher: (Real64.Real -> String) -> Bool = f;",
    "let nullary: Void -> Bool = f;",
  ].join("\n");

  const parsed = await parse(expected);
  const annotations = parsed.decls.map((decl) =>
    decl.kind === "LetDecl" ? decl.bindings[0].annotation : undefined
  );
  assertEquals(annotations.map((type) => type?.kind), [
    "TFn",
    "TFn",
    "TFn",
    "TFn",
    "TFn",
  ]);
  assertEquals(annotations[2]?.kind === "TFn" ? annotations[2].result.kind : undefined, "TFn");
  assertEquals(
    annotations[3]?.kind === "TFn" ? annotations[3].params[0].kind : undefined,
    "TFn",
  );

  assertEquals(compiledProbe.recognizeCompiled(expected), true);
  assertEquals(surfaceParser.parsesSurfaceSyntax(expected), true);
  const first = surfaceParser.formatSurfaceSource(source);
  assertEquals(first.name, "Some");
  assertEquals(first.a0, expected);
  const second = surfaceParser.formatSurfaceSource(expected);
  assertEquals(second.name, "Some");
  assertEquals(second.a0, expected);

  for (
    const invalid of [
      "let bad: (Real64.Real) = value;",
      "let bad: (Real64.Real) -> String = value;",
      "let bad: (Real64.Real) => String = value;",
    ]
  ) {
    let compilerAccepted = true;
    try {
      await parse(invalid);
    } catch {
      compilerAccepted = false;
    }
    assertEquals(compilerAccepted, false, invalid);
    assertEquals(compiledProbe.recognizeCompiled(invalid), false, invalid);
    assertEquals(surfaceParser.parsesSurfaceSyntax(invalid), false, invalid);
  }
});

Deno.test("frontend-v2 preserves and formats postfix type ascriptions", async () => {
  const source = "let answer=(1+2):Real64.Real;";
  const expected = "let answer = (1 + 2) : Real64.Real;";
  const first = surfaceParser.formatSurfaceSource(source);
  assertEquals(first.name, "Some");
  assertEquals(first.a0, expected);
  await parse(expected);
  const second = surfaceParser.formatSurfaceSource(expected);
  assertEquals(second.name, "Some");
  assertEquals(second.a0, expected);
});

Deno.test("frontend-v2 preserves and formats general expression and pattern constraints", async () => {
  const source = "record Point={x:Real64.Real,y:Real64.Real};let point=(.{x=1,y=2}:Point);" +
    "type Option<T>=None|Some<T>;let get=(value:Option<Real64.Real>)=>{" +
    "match(value){(Some(x):Option<Real64.Real>)=>{x},None=>{0}}};" +
    "let (left,(right:Real64.Real))=(1,2);let add=((x:Real64.Real),y)=>{x+y};";
  const expected = [
    "record Point = { x: Real64.Real, y: Real64.Real };",
    "let point = (.{ x = 1, y = 2 } : Point);",
    "type Option<T> = None | Some<T>;",
    "let get = (value: Option<Real64.Real>) => {",
    "  match(value) {",
    "    (Some(x) : Option<Real64.Real>) => {",
    "      x",
    "    },",
    "    None => {",
    "      0",
    "    }",
    "  }",
    "};",
    "let (left, (right : Real64.Real)) = (1, 2);",
    "let add = ((x : Real64.Real), y) => {",
    "  x + y",
    "};",
  ].join("\n");

  const parsed = await parse(expected);
  const get = parsed.decls[3];
  const lambda = get.kind === "LetDecl" ? get.bindings[0].value : undefined;
  const match = lambda?.kind === "Lambda" && lambda.body.kind === "Block"
    ? lambda.body.result
    : undefined;
  assertEquals(match?.kind === "Match" ? match.arms[0].pattern.kind : undefined, "PAscribed");
  assertEquals(compiledProbe.recognizeCompiled(expected), true);
  assertEquals(surfaceParser.parsesSurfaceSyntax(expected), true);

  const first = surfaceParser.formatSurfaceSource(source);
  assertEquals(first.name, "Some");
  assertEquals(first.a0, expected);
  const second = surfaceParser.formatSurfaceSource(expected);
  assertEquals(second.name, "Some");
  assertEquals(second.a0, expected);
});

Deno.test("frontend-v2 formats explicit nominal record expressions", async () => {
  const source =
    'record User={name:String,active:Bool};let name="Ada";let user=User{name,..User{name="Grace",active=false},active=true};';
  const expected =
    'record User = { name: String, active: Bool };\nlet name = "Ada";\nlet user = User{ name, ..User{ name = "Grace", active = false }, active = true };';
  const first = surfaceParser.formatSurfaceSource(source);
  assertEquals(first.name, "Some");
  assertEquals(first.a0, expected);
  await parse(expected);
  const second = surfaceParser.formatSurfaceSource(expected);
  assertEquals(second.name, "Some");
  assertEquals(second.a0, expected);
});

Deno.test("frontend-v2 parses and formats inferred nested aggregate initializers", async () => {
  const source = "let address = Winsock.sockaddr_in{sin_family=2,sin_addr={S_un={S_addr=0}}};";
  const formatted = surfaceParser.formatSurfaceSource(source);
  assertEquals(formatted.name, "Some");
  if (formatted.name !== "Some") return;
  assertStringIncludes(formatted.a0, "Winsock.sockaddr_in{");
  assertStringIncludes(formatted.a0, "sin_addr = { S_un = { S_addr = 0 } }");
  const before = await parse(source);
  const after = await parse(formatted.a0);
  assertEquals(normalizeFrontendSemanticAst(after), normalizeFrontendSemanticAst(before));
});

Deno.test("frontend-v2 formats parenthesized lambda sequences", async () => {
  const source = "let f=(x)=>(x;x);";
  const expected = "let f = (x) => (x; x);";
  const first = surfaceParser.formatSurfaceSource(source);
  assertEquals(first.name, "Some");
  assertEquals(first.a0, expected);
  await parse(expected);
  const second = surfaceParser.formatSurfaceSource(expected);
  assertEquals(second.name, "Some");
  assertEquals(second.a0, expected);
});

Deno.test("frontend-v2 formats lightweight chained curried lambdas", async () => {
  const source = "let add3=(a)=>(b)=>(c)=>{a+b+c};";
  const expected = "let add3 = (a) => (b) => (c) => {\n  a + b + c\n};";
  const first = surfaceParser.formatSurfaceSource(source);
  assertEquals(first.name, "Some");
  assertEquals(first.a0, expected);
  await parse(expected);
  const second = surfaceParser.formatSurfaceSource(expected);
  assertEquals(second.name, "Some");
  assertEquals(second.a0, expected);
});

Deno.test("frontend-v2 formats anonymous match functions in pipelines", async () => {
  const source = "let result=value:>match{Some(x)=>{x},None=>{0}}:>next;";
  const expected = "let result = value :> match {\n" +
    "  Some(x) => {\n" +
    "    x\n" +
    "  },\n" +
    "  None => {\n" +
    "    0\n" +
    "  }\n" +
    "} :> next;";
  const first = surfaceParser.formatSurfaceSource(source);
  assertEquals(first.name, "Some");
  assertEquals(first.a0, expected);
  await parse(expected);
  const second = surfaceParser.formatSurfaceSource(expected);
  assertEquals(second.name, "Some");
  assertEquals(second.a0, expected);
});

Deno.test("frontend-v2 binary chains retain each intermediate expression's source range", async () => {
  for (
    const [expression, left, right] of [
      ["offset + 12 + size", "offset + 12", "size"],
      ["offset + 12 * size", "offset", "12 * size"],
      ["offset * 12 + size", "offset * 12", "size"],
      ["offset - 12 - size", "offset - 12", "size"],
    ]
  ) {
    const source = `let next = ${expression};`;
    const module = await parse(source);
    const declaration = module.decls[0];
    if (declaration.kind !== "LetDecl") throw new Error("expected binding");
    const binary = declaration.bindings[0].value;
    if (binary.kind !== "Binary") throw new Error("expected binary expression");
    const text = (node: { span: { start: number; end: number } } | undefined) =>
      node && source.slice(node.span.start, node.span.end);
    assertEquals(text(binary.node), expression);
    assertEquals(text(binary.left.node), left);
    assertEquals(text(binary.right.node), right);
  }
});

Deno.test("frontend-v2 preserves named match parameter annotations in formatting and source spans", async () => {
  for (
    const source of [
      "let f=match(xs:List<Int64>,overlap:Int64,)=>{([],_)=>0,(_,_)=>overlap};",
      "let f=match(xs:List<Int64>,overlap)=> ([],_)=>0,(_,_)=>overlap;",
    ]
  ) {
    const before = await parse(source);
    const declaration = before.decls[0];
    if (declaration.kind !== "LetDecl") throw new Error("expected let declaration");
    const fn = declaration.bindings[0].value;
    if (fn.kind !== "Lambda") throw new Error("expected match function");
    assertEquals(fn.params[0].annotation?.kind, "TName");
    const annotation = fn.params[0].annotation!;
    assertEquals(
      source.slice(annotation.node!.span.start, annotation.node!.span.end),
      "List<Int64>",
    );
    assertEquals(
      source.slice(fn.params[0].pattern.node!.span.start, fn.params[0].pattern.node!.span.end),
      "xs",
    );
    for (
      const format of [surfaceParser.formatSurfaceSource, surfaceParser.formatSurfaceSourceFix]
    ) {
      const formatted = format(source);
      assertEquals(formatted.name, "Some");
      assertStringIncludes(formatted.a0, "xs: List<Int64>");
      assertEquals(
        normalizeFrontendSemanticAst(await parse(formatted.a0)),
        normalizeFrontendSemanticAst(before),
      );
      assertEquals(format(formatted.a0).a0, formatted.a0);
    }
  }
});

Deno.test("frontend-v2 constructs and canonically renders generated import captures", () => {
  const source = 'from "./x.wm" import *;\n' +
    'from "./x.wm" import * as X;\n' +
    'from "./x.wm" import {a,b as c};\n' +
    "from js.global import unsafe {Date};\n" +
    'from js.global("Deno") import unsafe {serve as run};\n' +
    'from js.module("x") import type {Foo: Bar};';
  const expected = 'from "./x.wm" import *;\n' +
    'from "./x.wm" import * as X;\n' +
    'from "./x.wm" import { a, b as c };\n' +
    "from js.global import unsafe { Date };\n" +
    'from js.global("Deno") import unsafe { serve as run };\n' +
    'from js.module("x") import type { Foo: Bar };';
  const first = surfaceParser.formatSurfaceSource(source);
  assertEquals(first.name, "Some");
  assertEquals(first.a0, expected);
  const second = surfaceParser.formatSurfaceSource(first.a0);
  assertEquals(second.name, "Some");
  assertEquals(second.a0, expected);
});

Deno.test("frontend-v2 canonically formats the math example through the Surface AST", async () => {
  const source = await Deno.readTextFile(
    new URL("../examples/exercises/math.wm", import.meta.url),
  );
  const first = surfaceParser.formatSurfaceSource(source);
  assertEquals(first.name, "Some");
  assertStringIncludes(
    first.a0,
    "let rec foldLeft = (fn, acc, list) => {\n" +
      "  match(list) {\n" +
      "    [] => {\n" +
      "      acc\n" +
      "    },",
  );
  assertStringIncludes(
    first.a0,
    "      if (fn(head)) {\n" +
      "        [head, ..filterList(fn, tail)]\n" +
      "      } else {",
  );
  const second = surfaceParser.formatSurfaceSource(first.a0);
  assertEquals(second.name, "Some");
  assertEquals(second.a0, first.a0);
});

function recoveryMarkSummary(
  marks: WorkmanList<SurfaceRecoveryMark>,
): readonly (readonly [number, number, string, string, string])[] {
  const output: [number, number, string, string, string][] = [];
  let remaining = marks;
  while (remaining.name === "Cons") {
    const [mark, rest] = [remaining.a0, remaining.a1];
    output.push([
      mark.id,
      mark.anchor,
      mark.expectedText,
      mark.rule,
      mark.repairClass.name,
    ]);
    remaining = rest;
  }
  return output;
}

async function* wmFiles(root: URL): AsyncGenerator<string> {
  yield* await semanticGoldenFiles(root);
}

Deno.test("frontend-v2 backports nested block comments and CR line-comment boundaries", async () => {
  const expected = normalizeFrontendSemanticAst(await parse("let x = 1; let y = 2;"));
  for (
    const source of [
      "/* SubsetML module */ let x = 1; /* outer /* nested */ still outer */ let y = 2; /* tail */",
      "let/* separator */x = 1; let y = 2;",
      "let x = 1;// comment\rlet y = 2;",
      "let x = 1;-- comment\r\nlet y = 2;",
      'let x = 1; /* quotes " and ` ${ are comment text */ let y = 2;',
    ]
  ) {
    assertEquals(recognizeGrammar(grammar, source), true, source);
    assertEquals(normalizeFrontendSemanticAst(await parse(source)), expected, source);
  }
  for (
    const source of [
      "/* unterminated",
      "let x = 1; /* outer /* closed inner */",
      "let x = 1; /* outer /* unclosed inner */",
    ]
  ) {
    assertEquals(recognizeGrammar(grammar, source), false, source);
    assertEquals(surfaceParser.parseSurfaceProgram(source).name, "None", source);
  }
});

Deno.test("frontend-v2 projects hex integers and exponent reals", async () => {
  for (
    const [spelling, kind, value] of [
      ["0x2a", "Int", 42],
      ["0xDEAD", "Int", 57005],
      ["0x1e3", "Int", 483],
      ["3e-7", "Float", 3e-7],
      ["3.32E+5", "Float", 332000],
      ["3.14", "Float", 3.14],
    ] as const
  ) {
    const source = `let x = ${spelling};`;
    assertEquals(recognizeGrammar(grammar, source), true, spelling);
    const module = await parse(source);
    const declaration = module.decls[0];
    if (declaration.kind !== "LetDecl") throw new Error("expected let declaration");
    const expr = declaration.bindings[0].value;
    assertEquals(expr.kind, kind, spelling);
    if (expr.kind !== "Int" && expr.kind !== "Float") throw new Error("expected number");
    assertEquals(expr.value, value, spelling);
  }
  const patterns = await parse("let choose = match(x) { -0x2a => { 0 }, 0xDEAD => { 1 }, }; ");
  assertEquals(
    normalizeFrontendSemanticAst(patterns),
    normalizeFrontendSemanticAst(
      await parse("let choose = match(x) { -42 => { 0 }, 57005 => { 1 }, };"),
    ),
  );
  for (
    const spelling of ["0x", "0X2a", "0x2ag", "42foo", "1e", "1e-", "1e+", "12e3foo", ".3", "4.E5"]
  ) {
    const source = `let x = ${spelling};`;
    assertEquals(recognizeGrammar(grammar, source), false, spelling);
    const recovered = decodeSurfaceProgram(surfaceParser.parseSurfaceProgram(source));
    // Existing committed brace completion may recover input rejected by strict recognition.
    if (recovered) assertEquals(recovered.marks.length > 0, true, spelling);
  }
});

Deno.test("frontend-v2 backports shared string escapes and gaps over Unicode scalars", async () => {
  for (
    const [body, expected] of [
      [String.raw`\a\b\v\f\r\n\t`, "\x07\b\v\f\r\n\t"],
      [String.raw`\^@\^A\^_`, "\x00\x01\x1f"],
      [String.raw`\065\999\u0041\u{1F600}\u{10FFFF}`, "A\u03e7A😀\u{10FFFF}"],
      [String.raw`\u{000041}\u{0FFFFF}`, "A\u{FFFFF}"],
      [String.raw`\'\"\\`, "'\"\\"],
      ["hello\\\r\n\t \\world", "helloworld"],
      ["😀", "😀"],
    ]
  ) {
    for (const delimiter of ['"', "`"]) {
      const source = `let text = ${delimiter}${body}${delimiter};`;
      assertEquals(recognizeGrammar(grammar, source), true, source);
      const module = await parse(source);
      const declaration = module.decls[0];
      if (declaration.kind !== "LetDecl") throw new Error("expected let");
      const value = declaration.bindings[0].value;
      if (value.kind !== "String") throw new Error("expected string");
      assertEquals(value.value, expected, source);
    }
  }
  for (
    const body of [
      String.raw`\uD800`,
      String.raw`\u{DFFF}`,
      String.raw`\u{00D800}`,
      String.raw`\u{110000}`,
      String.raw`\u{1234567}`,
      String.raw`\u{}`,
      String.raw`\u123`,
      String.raw`\12`,
      String.raw`\^a`,
      String.raw`\q`,
      "bad\\ \nmissing gap closer",
      "\ud800",
      "\udfff",
    ]
  ) {
    for (const delimiter of ['"', "`"]) {
      const source = `let text = ${delimiter}${body}${delimiter};`;
      assertEquals(recognizeGrammar(grammar, source), false, source);
      const surface = decodeSurfaceProgram(surfaceParser.parseSurfaceProgram(source));
      if (surface) assertEquals(surface.marks.length > 0, true, source);
    }
  }
});

Deno.test("frontend-v2 character literals contain exactly one decoded scalar", async () => {
  for (
    const [body, expected] of [
      ["a", "a"],
      ["😀", "😀"],
      [String.raw`\'`, "'"],
      [String.raw`\n`, "\n"],
      [String.raw`\065`, "A"],
      [String.raw`\u0041`, "A"],
      [String.raw`\u{1F600}`, "😀"],
      [String.raw`\^A`, "\x01"],
      ["\\ \n\\a\\\t\\", "a"],
    ]
  ) {
    const source = `let c = '${body}';`;
    assertEquals(recognizeGrammar(grammar, source), true, source);
    const module = await parse(source);
    const decl = module.decls[0];
    if (decl.kind !== "LetDecl") throw new Error("expected let");
    assertEquals(decl.bindings[0].value.kind, "Char");
    if (decl.bindings[0].value.kind !== "Char") throw new Error("expected character");
    assertEquals(decl.bindings[0].value.value, expected);
  }
  for (
    const body of [
      "",
      "ab",
      "é",
      "\ud800",
      String.raw`\uD800`,
      String.raw`\u{110000}`,
      String.raw`\q`,
      "\\ \n\\",
    ]
  ) {
    const source = `let c = '${body}';`;
    assertEquals(recognizeGrammar(grammar, source), false, source);
    const surface = decodeSurfaceProgram(surfaceParser.parseSurfaceProgram(source));
    if (surface) assertEquals(surface.marks.length > 0, true, source);
  }
  assertEquals(recognizeGrammar(grammar, "let c = 'unterminated;"), false);
});

Deno.test("character delimiters and primed names preserve top-level phrase boundaries", () => {
  const source = "let x' = ';'; let y'' = '{'; let z = '\\'';";
  assertEquals(topLevelPhraseRanges(source).length, 3);
  assertEquals(topLevelPhraseEnd(source), source.length);
  const withGap = "let c = '\\ \n\\a\\ \n\\'; let x' = 1;";
  assertEquals(topLevelPhraseRanges(withGap).length, 2);
  assertEquals(topLevelPhraseEnd(withGap), withGap.length);
});

Deno.test("frontend-v2 parses and formats unqualified unsafe C wildcard imports", async () => {
  const source = 'from c.header("winsock2.h", lib: "ws2_32") import unsafe *;';
  const formatted = surfaceParser.formatSurfaceSource(source);
  assertEquals(formatted.name, "Some");
  if (formatted.name !== "Some") return;
  assertStringIncludes(formatted.a0, "import unsafe *;");
  const parsed = await parse(source);
  const decl = parsed.decls[0];
  assertEquals(decl.kind, "JsImportDecl");
  if (decl.kind === "JsImportDecl" && decl.clause.kind === "Named") {
    assertEquals(decl.clause.all, true);
    assertEquals(decl.clause.unsafe, true);
  }
  assertEquals(
    normalizeFrontendSemanticAst(await parse(formatted.a0)),
    normalizeFrontendSemanticAst(parsed),
  );
});

Deno.test("frontend-v2 retains exact integer tokens through expression and pattern formatting", async () => {
  const source = `let value: Word64.Word = 0xffffffffffffffff;
let pick = match(value) { 18446744073709551615 => { 1 }, _ => { 0 } };`;
  const before = await parse(source);
  const formatted = surfaceParser.formatSurfaceSource(source);
  assertEquals(formatted.name, "Some");
  if (formatted.name !== "Some") return;
  assertStringIncludes(formatted.a0, "0xffffffffffffffff");
  assertStringIncludes(formatted.a0, "18446744073709551615");
  assertEquals(
    normalizeFrontendSemanticAst(await parse(formatted.a0)),
    normalizeFrontendSemanticAst(before),
  );
  const declaration = before.decls[0];
  if (declaration.kind !== "LetDecl" || declaration.bindings[0].value.kind !== "Int") {
    throw new Error("missing integer literal");
  }
  assertEquals(declaration.bindings[0].value.exact, "0xffffffffffffffff");
});
