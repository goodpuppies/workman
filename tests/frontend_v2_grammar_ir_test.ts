import { assertEquals, assertStringIncludes, assertThrows } from "@std/assert";
import {
  hashGrammarIr,
  inventoryGrammar,
  parseWorkmanGrammar,
} from "../scripts/frontend_v2_grammar_ir.ts";
import { decodeSurfaceProgram } from "../src/frontend_v2_surface_loader.ts";
import {
  FRONTEND_V2_GENERATOR_CONTRACT_VERSION,
  validateGeneratorContract,
} from "../tooling/frontend-v2/generator/contract.ts";
import { classifyGrammarActions } from "../tooling/frontend-v2/generator/action_ir.ts";
import { emitCompiledProbe } from "../tooling/frontend-v2/generator/compiled_probe_emitter.ts";
import { inventoryInitializer } from "../tooling/frontend-v2/generator/initializer_inventory.ts";
import { frontendV2RecoveryAnnotations } from "../tooling/frontend-v2/generator/recovery_annotations.ts";
import {
  formatterFixtures,
  negativeRecognizerSmokeFixtures,
  recognizerSmokeFixtures,
} from "../tooling/frontend-v2/generator/fixtures.ts";
import { recognizeGrammar } from "../tooling/frontend-v2/generator/recognizer.ts";
import {
  frontendV2SemanticGolden,
  repositoryWmPath,
  semanticGoldenFiles,
} from "./frontend_v2_semantic_golden.ts";

const surfaceParser = await import("../src/generated/frontend_v2_parser.js") as {
  parseSurfaceProgram(source: string): unknown;
};

const grammarPath = new URL("../src/grammar.peggy", import.meta.url);
const grammarSource = await Deno.readTextFile(grammarPath);
const grammar = parseWorkmanGrammar(grammarSource, "src/grammar.peggy");

Deno.test("frontend-v2 grammar IR normalizes every current Peggy construct", () => {
  const inventory = inventoryGrammar(grammar);
  assertEquals(inventory.ruleCount, 181);
  assertEquals(inventory.unresolvedRuleReferences, []);
  assertEquals(inventory.actionClassifications, {
    mechanical: 0,
    named: 0,
    unclassified: 281,
  });
  assertEquals(inventory.expressionKinds, {
    action: 280,
    any: 4,
    choice: 89,
    class: 60,
    group: 34,
    labeled: 384,
    literal: 422,
    oneOrMore: 14,
    optional: 114,
    ruleRef: 910,
    semanticAnd: 1,
    sequence: 308,
    simpleNot: 63,
    text: 10,
    zeroOrMore: 63,
  });
});

Deno.test("frontend-v2 grammar IR and action identities are deterministic", () => {
  const second = parseWorkmanGrammar(grammarSource, "src/grammar.peggy");
  assertEquals(second, grammar);
  assertEquals(new Set(grammar.actions.map((action) => action.id)).size, grammar.actions.length);
});

Deno.test("frontend-v2 grammar IR has a reproducible structural golden", async () => {
  assertEquals(
    await hashGrammarIr(grammar),
    "7441a57a819664f408d84963565f0c2d5c7dfb9077d5f205d4f52d556acb04aa",
  );
});

Deno.test("frontend-v2 classifies every Peggy action without evaluating JavaScript", () => {
  const actions = classifyGrammarActions(grammar.actions);
  assertEquals(actions.filter((action) => action.kind === "mechanical").length, 270);
  assertEquals(
    actions.filter((action) => action.kind === "named").map((action) => action.actionId),
    [
      "Start:root.expression.elements.0",
      "TypeDeclBody:root",
      "MatchFn:root",
      "PipelineInput:root",
      "PipelineExpression:root",
      "PipelinePipe:root",
      "Binary:root",
      "Pipe:root",
      "Postfix:root",
      "BlockSeqBody:root",
      "ParenSeqBody:root",
    ],
  );
});

Deno.test("frontend-v2 inventories every initializer helper as a named WM boundary", () => {
  const initializer = inventoryInitializer(grammar);
  assertEquals(initializer.state, [
    { jsName: "nextNodeId", wmName: "nextNodeId", initialValue: 0 },
    { jsName: "nextLiftId", wmName: "nextLiftId", initialValue: 0 },
    { jsName: "nextAnonymousMatchId", wmName: "nextAnonymousMatchId", initialValue: 0 },
    { jsName: "nextPlaceholderId", wmName: "nextPlaceholderId", initialValue: 0 },
    { jsName: "nextPipelineId", wmName: "nextPipelineId", initialValue: 0 },
  ]);
  assertEquals(initializer.helpers.map((helper) => helper.jsName), [
    "pipelineLambdaParams",
    "matchArmPattern",
    "decodeLiteralBody",
    "span",
    "node",
    "at",
    "atSpan",
    "integerLiteral",
    "isDecl",
    "implicitVoid",
    "spanFromStartToLoc",
    "longId",
    "spelling",
    "longNode",
    "mod",
    "topExpression",
    "asCtor",
    "nilExpr",
    "consExpr",
    "listExpr",
    "nilPattern",
    "consPattern",
    "listPattern",
    "recordField",
    "recordSpread",
    "recordPatternField",
    "jsonField",
    "varExpr",
    "callExpr",
    "partialCall",
    "callExprAtSpan",
    "tupleExpr",
    "matchExpr",
    "anonymousMatchFn",
    "liftedParam",
    "liftedLambda",
    "ascribedExpr",
    "ascribedPattern",
    "maybeAscribedPattern",
    "taskTupleLift",
    "carrierTupleLift",
  ]);
});

Deno.test("frontend-v2 generator contract enforces the exception cap and known rules", () => {
  const actions = classifyGrammarActions(grammar.actions);
  const initializer = inventoryInitializer(grammar);
  const base = {
    version: FRONTEND_V2_GENERATOR_CONTRACT_VERSION,
    grammar,
    initializer,
    actions,
    recoveries: frontendV2RecoveryAnnotations,
  } as const;
  validateGeneratorContract({ ...base, exceptions: [] });
  assertEquals(frontendV2RecoveryAnnotations.length, 30);
  assertEquals(
    frontendV2RecoveryAnnotations.map(({ rule, token }) => `${rule}:${token}`),
    [
      "TopPhrase:;",
      "SemiToken:;",
      "ImportClause:{",
      "ImportClause:}",
      "JsImportClauseBody:{",
      "JsImportClauseBody:}",
      "RecordDecl:{",
      "RecordDecl:}",
      "MatchExpr:{",
      "MatchExpr:}",
      "MatchFn:{",
      "MatchFn:}",
      "AnonymousMatchFn:{",
      "AnonymousMatchFn:}",
      "LambdaBlock:{",
      "LambdaBlock:}",
      "PipelineLambdaBlock:{",
      "PipelineLambdaBlock:}",
      "JsonExpr:{",
      "JsonExpr:}",
      "RecordExpr:{",
      "RecordExpr:}",
      "Block:{",
      "Block:}",
      "RecordPattern:{",
      "RecordPattern:}",
      "RecordLetPattern:{",
      "RecordLetPattern:}",
      "RecordParamPattern:{",
      "RecordParamPattern:}",
    ],
  );
  assertThrows(
    () => validateGeneratorContract({ ...base, actions: actions.slice(1), exceptions: [] }),
    Error,
    "unclassified",
  );
  assertThrows(
    () =>
      validateGeneratorContract({
        ...base,
        exceptions: Array.from({ length: 9 }, (_, index) => ({
          peggyRule: "Start",
          kind: "grammar" as const,
          wmFunction: `exception${index}`,
          reason: "fixture-only cap check",
          fixture: `cap-${index}`,
        })),
      }),
    Error,
    "generator exception cap exceeded",
  );
  assertThrows(
    () =>
      validateGeneratorContract({
        ...base,
        exceptions: [{
          peggyRule: "MissingRule",
          kind: "grammar",
          wmFunction: "missingRule",
          reason: "unknown rule check",
          fixture: "unknown-rule",
        }],
      }),
    Error,
    "unknown rule",
  );
  assertThrows(
    () =>
      validateGeneratorContract({
        ...base,
        exceptions: [],
        recoveries: [
          ...frontendV2RecoveryAnnotations,
          frontendV2RecoveryAnnotations[0],
        ],
      }),
    Error,
    "annotated twice",
  );
  assertThrows(
    () =>
      validateGeneratorContract({
        ...base,
        exceptions: [],
        recoveries: [{
          rule: "TopPhrase",
          after: "fixture",
          token: "{",
          synchronizeAt: ["end of input"],
        }],
      }),
    Error,
    "no required literal",
  );
});

Deno.test("frontend-v2 compiled recovery is driven by declared annotations", () => {
  const withoutRecoveries = [...emitCompiledProbe(grammar, "fixture", []).values()].join("\n");
  assertEquals(withoutRecoveries.includes('"TopPhrase:semicolon"'), false);
  assertEquals(withoutRecoveries.includes('"RecordExpr:open-brace"'), false);

  const withRecoveries = [
    ...emitCompiledProbe(grammar, "fixture", frontendV2RecoveryAnnotations).values(),
  ].join("\n");
  assertStringIncludes(withRecoveries, '"TopPhrase:semicolon"');
  assertStringIncludes(withRecoveries, '"RecordExpr:open-brace"');
  assertStringIncludes(withRecoveries, '"RecordExpr:close-brace"');
});

Deno.test("frontend-v2 compiled rules call each other directly", () => {
  const files = emitCompiledProbe(grammar, "fixture", frontendV2RecoveryAnnotations);
  const dispatch = files.get("compiled_probe_dispatch.wm")!;
  const rules = files.get("compiled_probe_rules.wm")!;

  assertStringIncludes(dispatch, "enter_Start(newCompiledParser(), source, 0,");
  assertEquals(rules.includes("match((name, recover))"), false);
  for (const rule of grammar.rules) {
    assertStringIncludes(rules, `and enter_${rule.name} = (`);
  }
});

Deno.test("frontend-v2 generated recognizer accepts every positive smoke fixture", () => {
  for (const fixture of recognizerSmokeFixtures) {
    assertEquals(
      decodeSurfaceProgram(surfaceParser.parseSurfaceProgram(fixture.source)) !== undefined,
      true,
      fixture.name,
    );
  }
});

Deno.test("frontend-v2 normalized IR matches generated recognition smoke cases", () => {
  for (const fixture of recognizerSmokeFixtures) {
    assertEquals(recognizeGrammar(grammar, fixture.source), true, fixture.name);
    assertEquals(
      decodeSurfaceProgram(surfaceParser.parseSurfaceProgram(fixture.source)) !== undefined,
      true,
      fixture.name,
    );
  }
  for (const fixture of negativeRecognizerSmokeFixtures) {
    assertEquals(recognizeGrammar(grammar, fixture.source), false, fixture.name);
    const recovered = decodeSurfaceProgram(surfaceParser.parseSurfaceProgram(fixture.source));
    if (recovered) {
      assertEquals(recovered.marks.length > 0, true, fixture.name);
      assertEquals(
        recovered.marks.every((mark) => [";", "{", "}"].includes(mark.expectedText)),
        true,
        fixture.name,
      );
    }
  }
});

Deno.test("frontend-v2 normalized IR matches the repository semantic golden corpus", async () => {
  const roots = [
    new URL("../std", import.meta.url),
    new URL("../examples", import.meta.url),
    new URL("../tooling", import.meta.url),
  ];
  const checked: string[] = [];
  for (const root of roots) {
    for await (const path of wmFiles(root)) {
      const source = await Deno.readTextFile(path);
      const relative = repositoryWmPath(path);
      const expected = frontendV2SemanticGolden.files[relative];
      if (expected === undefined) throw new Error(`missing semantic golden for ${relative}`);
      const accepted = expected !== null;
      const surface = decodeSurfaceProgram(surfaceParser.parseSurfaceProgram(source));
      // The corpus includes deliberately damaged editor examples. The Surface
      // parser can recover these; the plain grammar recognizer cannot insert
      // the missing tokens recorded by recovery marks.
      assertEquals(
        recognizeGrammar(grammar, source),
        accepted && surface?.marks.length === 0,
        relative,
      );
      assertEquals(
        surface !== undefined,
        accepted,
        relative,
      );
      checked.push(relative);
    }
  }
  assertEquals(checked.sort(), Object.keys(frontendV2SemanticGolden.files).sort());
});

Deno.test("frontend-v2 Phase 0 formatter fixtures declare stable mode outputs", () => {
  assertEquals(formatterFixtures.length >= 4, true);
  for (const fixture of formatterFixtures) {
    assertEquals(fixture.real.endsWith("\n"), true, fixture.name);
    assertEquals(fixture.realFix.endsWith("\n"), true, fixture.name);
  }
});

async function* wmFiles(root: URL): AsyncGenerator<string> {
  yield* await semanticGoldenFiles(root);
}
