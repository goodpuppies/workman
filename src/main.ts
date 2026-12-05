import {
  checkProgram,
  compileFile,
  compileFileArtifacts,
  compileLibraryFile,
  coreFile,
  ModuleAnalysisError,
} from "./compiler.ts";
import { dirname } from "node:path";
import { compileArguments, compileExecutable } from "./executable.ts";
import {
  formatDiagnosticDocument,
  formatDiagnosticInspection,
  formatError,
  formatReplDiagnostic,
  formatReplError,
  FrontendDiagnosticBundleError,
  FrontendDiagnosticError,
} from "./diagnostics.ts";
import { type Document, renderDocument } from "../tooling/tuiman/document.ts";
import { ParseError } from "./parser.ts";
import { moduleNodeForPath } from "./module_graph.ts";
import { runFile } from "./run.ts";
import { typeDebugFile } from "./type_debug.ts";
import {
  exitIfTerminated,
  handleTerminationSignals,
  terminationExitCode,
} from "./child_runtime.ts";
import { evaluateReplFile, runInteractiveRepl, watchReplChanges } from "./repl.ts";
import { FrontendV2ParseCache } from "./frontend_v2_parse_cache.ts";
import { watchFile } from "./watch.ts";
import { formatFrontendV2Source } from "./frontend_v2_formatter.ts";
import { withCompilerProgress } from "./progress.ts";
import denoConfig from "../deno.json" with { type: "json" };

const commands = new Set([
  "check",
  "compile",
  "compile-library",
  "compile-library-json",
  "content-mapper",
  "run",
  "watch",
  "repl",
  "err",
  "fmt",
  "lsp",
  "problems",
  "pakman",
  "sml",
  "translate",
  "test",
  "todo",
  "what",
  "type-debug",
  "help",
  "version",
]);
const VERSION = denoConfig.version;

export async function runCli(args: string[]): Promise<number> {
  return await main(args).catch((error) => {
    reportError(error);
    return 1;
  });
}

function reportError(error: unknown): void {
  if (error instanceof ParseError) {
    console.error(formatError(error.message, error.filePath, error.source, error.span));
  } else if (error instanceof ModuleAnalysisError) {
    if (error.originalError instanceof ParseError) {
      console.error(
        formatError(
          error.originalError.message,
          error.originalError.filePath || error.path,
          error.originalError.source,
          error.originalError.span,
        ),
      );
    } else if (error.originalError instanceof FrontendDiagnosticError) {
      printDiagnostic(
        formatDiagnosticDocument(error.originalError.diagnostic, error.path, error.source),
      );
      for (const diagnostic of error.diagnostics) {
        printDiagnostic(formatDiagnosticDocument(diagnostic, error.path, error.source));
      }
    } else if (error.originalError instanceof FrontendDiagnosticBundleError) {
      printDiagnosticBundle(error.originalError, error.path, error.source);
    } else {
      console.error(formatError(error.message, error.path, error.source, undefined));
      for (const diagnostic of error.diagnostics) {
        printDiagnostic(formatDiagnosticDocument(diagnostic, error.path, error.source));
      }
    }
  } else if (error instanceof FrontendDiagnosticError) {
    printDiagnostic(formatDiagnosticDocument(error.diagnostic, undefined, undefined));
  } else if (error instanceof FrontendDiagnosticBundleError) {
    printDiagnosticBundle(error, undefined, undefined);
  } else {
    console.error(error instanceof Error ? error.message : String(error));
  }
}

function printDiagnostic(document: Document): void {
  console.error(renderDocument(document, Deno.stderr.isTerminal() && !Deno.noColor));
}

function printDiagnosticBundle(
  error: FrontendDiagnosticBundleError,
  filePath: string | undefined,
  source: string | undefined,
): void {
  if (error.primary instanceof FrontendDiagnosticError) {
    printDiagnostic(formatDiagnosticDocument(error.primary.diagnostic, filePath, source));
  } else {
    console.error(formatError(error.message, filePath, source, undefined).trimEnd());
  }
  for (const diagnostic of error.diagnostics) {
    printDiagnostic(formatDiagnosticDocument(diagnostic, filePath, source));
  }
}

function reportReplError(error: unknown): void {
  if (error instanceof ParseError) {
    console.error(formatReplError(error.message, error.filePath, error.source, error.span));
  } else if (error instanceof ModuleAnalysisError) {
    if (error.originalError instanceof ParseError) {
      console.error(
        formatReplError(
          error.originalError.message,
          error.originalError.filePath || error.path,
          error.originalError.source,
          error.originalError.span,
        ),
      );
    } else if (error.originalError instanceof FrontendDiagnosticError) {
      console.error(formatReplDiagnostic(error.originalError.diagnostic, error.path, error.source));
      for (const diagnostic of error.diagnostics) {
        console.error(formatReplDiagnostic(diagnostic, error.path, error.source));
      }
    } else if (error.originalError instanceof FrontendDiagnosticBundleError) {
      if (error.originalError.primary instanceof FrontendDiagnosticError) {
        console.error(
          formatReplDiagnostic(error.originalError.primary.diagnostic, error.path, error.source),
        );
      } else {
        console.error(
          formatReplError(error.originalError.message, error.path, error.source, undefined),
        );
      }
      for (const diagnostic of error.originalError.diagnostics) {
        console.error(formatReplDiagnostic(diagnostic, error.path, error.source));
      }
    } else {
      console.error(formatReplError(error.message, error.path, error.source, undefined));
    }
  } else if (error instanceof FrontendDiagnosticError) {
    console.error(formatReplDiagnostic(error.diagnostic, undefined, undefined));
  } else if (error instanceof FrontendDiagnosticBundleError) {
    if (error.primary instanceof FrontendDiagnosticError) {
      console.error(formatReplDiagnostic(error.primary.diagnostic, undefined, undefined));
    } else {
      console.error(formatReplError(error.message, undefined, undefined, undefined));
    }
    for (const diagnostic of error.diagnostics) {
      console.error(formatReplDiagnostic(diagnostic, undefined, undefined));
    }
  } else {
    console.error(error instanceof Error ? error.message : String(error));
  }
}

if (import.meta.main) {
  Deno.exitCode = await runCli(Deno.args);
}

export async function main(args: string[]): Promise<number> {
  const [head, ...rest] = args;
  if (!head) return await replCommand([]);
  if (head === "--help" || head === "-h") {
    usage();
    return 0;
  }
  if (head === "--version" || head === "-V" || head === "-v") {
    version();
    return 0;
  }
  if (!commands.has(head) && !head.endsWith(".wm")) {
    console.error(`unknown command: ${head}`);
    console.error("try: wm --help");
    return 2;
  }
  const command = commands.has(head) ? head : "compile";
  const commandArgs = command === head ? rest : args;

  switch (command) {
    case "check":
      return await checkCommand(commandArgs);
    case "compile":
      return await compileCommand(commandArgs);
    case "compile-library":
      return await compileLibraryCommand(commandArgs);
    case "compile-library-json": {
      if (commandArgs.length !== 1) throw new Error("compile-library-json requires one WM path");
      const { compileIntegration } = await import("./integrations/compile.ts");
      console.log(JSON.stringify(await compileIntegration(commandArgs[0])));
      return 0;
    }
    case "content-mapper": {
      if (commandArgs.length) throw new Error("content-mapper accepts no arguments");
      const { runContentMapper } = await import("./content_mapper/server.ts");
      await runContentMapper();
      return 0;
    }
    case "run":
      return await runCommand(commandArgs);
    case "watch":
      return await watchCommand(commandArgs);
    case "repl":
      return await replCommand(commandArgs);
    case "err":
      return await errCommand(commandArgs);
    case "fmt":
      return await fmtCommand(commandArgs);
    case "lsp":
      return await lspCommand(commandArgs);
    case "problems":
      return await problemsCommand(commandArgs);
    case "pakman":
      return await pakmanCommand(commandArgs);
    case "translate": {
      const { translateCommand } = await import("./translate.ts");
      return await translateCommand(commandArgs);
    }
    case "sml": {
      const { smlCommand } = await import("./sml_target.ts");
      return await smlCommand(commandArgs);
    }
    case "test":
      return await testCommand(commandArgs);
    case "todo":
    case "what":
      return await todoCommand(commandArgs, command);
    case "type-debug":
      return await typeDebugCommand(commandArgs);
    case "version":
      version();
      return 0;
    case "help":
    default:
      usage();
      return command === "help" ? 0 : 2;
  }
}

async function checkCommand(args: string[]): Promise<number> {
  const [input] = args;
  if (!input) return missingInput("check");
  const analysis = await withCompilerProgress(
    (options) => checkProgram(input, options),
    ["load modules", "analyze"],
  );
  for (const id of analysis.graph.order) {
    const node = analysis.graph.nodes.get(id);
    const result = analysis.results.get(id);
    const source = node?.source ?? "";
    for (const diagnostic of result?.diagnostics ?? []) {
      printDiagnostic(formatDiagnosticDocument(diagnostic, node?.path ?? "<module>", source));
    }
  }
  console.log("ok");
  return 0;
}

async function compileCommand(args: string[]): Promise<number> {
  const { input, output, executable } = compileArguments(args);
  if (!input) return missingInput("compile");
  if (!output) {
    console.log(await withCompilerProgress((options) => compileFile(input, options)));
    return 0;
  }
  const artifacts = await withCompilerProgress((options) => compileFileArtifacts(input, options));
  if (executable) return await compileExecutable(artifacts, output);
  const outputDir = dirname(output);
  await Deno.mkdir(outputDir, { recursive: true });
  for (const artifact of artifacts) {
    const target = artifact.kind === "entry" ? output : `${outputDir}/${artifact.path}`;
    await Deno.writeTextFile(target, artifact.code);
  }
  return 0;
}

async function compileLibraryCommand(args: string[]): Promise<number> {
  const [input, output] = args;
  if (!input) return missingInput("compile-library");
  const js = await withCompilerProgress((options) => compileLibraryFile(input, options));
  if (output) await Deno.writeTextFile(output, js);
  else console.log(js);
  return 0;
}

async function runCommand(args: string[]): Promise<number> {
  const separator = args.indexOf("--");
  const inputArgs = separator === -1 ? args : args.slice(0, separator);
  const programArgs = separator === -1 ? [] : args.slice(separator + 1);
  const [input] = inputArgs;
  if (!input) return missingInput("run");
  const { isRunFile, runProjectCommand } = await import("./project_commands.ts");
  if (!isRunFile(input)) {
    const forwarded = separator === -1 ? args.slice(1) : [...inputArgs.slice(1), ...programArgs];
    return await runProjectCommand(input, forwarded);
  }
  return (await runFile(input, { args: programArgs })).code;
}

async function watchCommand(args: string[]): Promise<number> {
  const separator = args.indexOf("--");
  const inputArgs = separator === -1 ? args : args.slice(0, separator);
  const programArgs = separator === -1 ? [] : args.slice(separator + 1);
  const [input] = inputArgs;
  if (!input) return missingInput("watch");
  const controller = new AbortController();
  let exitCode = 0;
  // Ctrl-C, a closed terminal or a `kill` stops the running program and then the watcher.
  const stopHandlingSignals = handleTerminationSignals((signal) => {
    exitCode = terminationExitCode[signal];
    controller.abort();
  });
  try {
    await watchFile(input, {
      args: programArgs,
      onError: reportError,
      signal: controller.signal,
    });
    return exitCode;
  } finally {
    stopHandlingSignals();
  }
}

async function replCommand(args: string[]): Promise<number> {
  const { input, mode, options } = parseReplArguments(args);
  if (!input || mode) {
    return await runInteractiveRepl({
      ...options,
      initialSource: input,
      exitAfterInitial: mode === "eval",
      onError: reportReplError,
    });
  }
  // Each save recompiles the file, so the modules it imports are parsed once and reused.
  const watchOptions = { ...options, frontendV2ParseCache: new FrontendV2ParseCache() };
  for await (const _ of watchReplChanges(input)) {
    try {
      const result = await evaluateReplFile(input, watchOptions);
      clearReplOutput();
      await Deno.stdout.write(result.stdout);
      await Deno.stderr.write(result.stderr);
      for (const error of result.staticErrors ?? []) reportReplError(error);
    } catch (error) {
      clearReplOutput();
      reportReplError(error);
    }
    // Ctrl-C during an evaluation ended the evaluation; it ends the watch too.
    exitIfTerminated();
  }
  return 0;
}

export function parseReplArguments(args: string[]): {
  input: string | undefined;
  mode?: "eval" | "preload";
  options: { frontend?: "v2" };
} {
  const v2 = args.includes("--v2");
  const operands = args.filter((arg) => arg !== "--v2");
  const preload = operands[0] === "preload";
  const inputs = preload ? operands.slice(1) : operands;
  if (inputs.length > 1 || preload && inputs.length !== 1) {
    throw new Error('usage: wm repl [--v2] [file.wm | "code" | preload "code"]');
  }
  const input = inputs[0];
  return {
    input,
    ...(preload
      ? { mode: "preload" as const }
      : input !== undefined && !input.endsWith(".wm")
      ? { mode: "eval" as const }
      : {}),
    options: v2 ? { frontend: "v2" } : {},
  };
}

function clearReplOutput(): void {
  if (Deno.stdout.isTerminal()) console.log("\x1b[2J\x1b[H");
}

async function errCommand(args: string[]): Promise<number> {
  const [input] = args;
  if (!input) return missingInput("err");

  const inspections: string[] = [];
  let foundError = false;
  try {
    const compiled = await withCompilerProgress(
      (options) => coreFile(input, options),
      ["load modules", "analyze", "build core"],
    );
    for (const [id, result] of compiled.results) {
      const path = compiled.graph.nodes.get(id)?.path ?? "<module>";
      const source = compiled.graph.nodes.get(id)?.source ?? "";
      for (const diagnostic of result.diagnostics) {
        inspections.push(formatDiagnosticInspection(diagnostic, path, source));
        foundError ||= diagnostic.severity === "error";
      }
    }
  } catch (error) {
    foundError = true;
    if (error instanceof ModuleAnalysisError) {
      collectErrorInspections(error.originalError, error.path, error.source, inspections);
      for (const diagnostic of error.diagnostics) {
        inspections.push(formatDiagnosticInspection(diagnostic, error.path, error.source));
      }
    } else {
      collectErrorInspections(error, undefined, undefined, inspections);
    }
  }

  if (inspections.length === 0) {
    console.error("err: no compiler or runner errors found");
    return 0;
  }
  for (const [index, inspection] of uniqueInspections(inspections).entries()) {
    console.error(formatInspectionBlock(index + 1, inspection));
  }
  console.error("\n--- compiler state ---\n");
  console.error(await debugWithProgress(input));
  return foundError ? 1 : 0;
}

async function fmtCommand(args: string[]): Promise<number> {
  const stdout = args.includes("--stdout");
  const fix = args.includes("--fix");
  const supported = new Set(["--stdout", "--fix"]);
  const unsupported = args.filter((arg) => arg.startsWith("-") && !supported.has(arg));
  if (unsupported.length > 0) {
    console.error(`unknown fmt option: ${unsupported[0]}`);
    console.error("usage: wm fmt [--stdout] [--fix] <input.wm>");
    return 2;
  }
  const inputs = args.filter((arg) => !supported.has(arg));
  if (inputs.length !== 1) {
    console.error("usage: wm fmt [--stdout] [--fix] <input.wm>");
    console.error("try: wm --help");
    return 2;
  }
  const [input] = inputs;
  const source = await Deno.readTextFile(input);
  const formatted = await formatFrontendV2Source(source, input, fix);
  if (stdout) {
    await Deno.stdout.write(new TextEncoder().encode(formatted));
  } else {
    if (formatted !== source) await Deno.writeTextFile(input, formatted);
  }
  return 0;
}

function collectErrorInspections(
  error: unknown,
  filePath: string | undefined,
  source: string | undefined,
  inspections: string[],
): void {
  if (error instanceof FrontendDiagnosticError) {
    inspections.push(formatDiagnosticInspection(error.diagnostic, filePath, source));
    return;
  }
  if (error instanceof FrontendDiagnosticBundleError) {
    collectErrorInspections(error.primary, filePath, source, inspections);
    for (const diagnostic of error.diagnostics) {
      inspections.push(formatDiagnosticInspection(diagnostic, filePath, source));
    }
    return;
  }
  if (error instanceof ParseError) {
    inspections.push(
      formatError(error.message, error.filePath ?? filePath, error.source ?? source, error.span),
    );
    return;
  }
  inspections.push(
    formatError(
      error instanceof Error ? error.message : String(error),
      filePath,
      source,
      undefined,
    ),
  );
}

function uniqueInspections(inspections: string[]): string[] {
  return [...new Set(inspections)];
}

function formatInspectionBlock(number: number, inspection: string): string {
  const label = `error ${number}`;
  return [
    inspectionDivider(label),
    inspection,
    inspectionDivider(`${label} end`),
  ].join("\n\n");
}

function inspectionDivider(label: string): string {
  return `-- ${label} ${"-".repeat(Math.max(1, 64 - label.length - 3))}`;
}

async function typeDebugCommand(args: string[]): Promise<number> {
  const [input] = args;
  if (!input) return missingInput("type-debug");
  console.log(await debugWithProgress(input));
  return 0;
}

function debugWithProgress(input: string): Promise<string> {
  return withCompilerProgress(
    (options) => typeDebugFile(input, options),
    ["load modules", "analyze"],
  );
}

function missingInput(command: string): number {
  console.error(`usage: wm ${command} <input.wm>`);
  console.error(`try: wm --help`);
  return 2;
}

async function lspCommand(args: string[]): Promise<number> {
  if (args.length > 1 || (args.length === 1 && args[0] !== "--stdio")) {
    console.error("usage: wm lsp [--stdio]");
    return 2;
  }
  const { runServer } = await import("./lsp/server.ts");
  await runServer();
  return 0;
}

async function problemsCommand(args: string[]): Promise<number> {
  const { problemsCommand } = await import("./problems.ts");
  return await problemsCommand(args);
}

async function pakmanCommand(args: string[]): Promise<number> {
  const { pakmanCommand } = await import("./pakman.ts");
  return await pakmanCommand(args);
}

async function testCommand(args: string[]): Promise<number> {
  const { testCommand } = await import("./test.ts");
  return await testCommand(args);
}

async function todoCommand(args: string[], command: "todo" | "what"): Promise<number> {
  if (args.length !== 1) {
    console.error(`usage: wm ${command} <input.wm>`);
    return 2;
  }
  const { collectTodos, formatTodos } = await import("./todo.ts");
  const todos = await withCompilerProgress((options) => {
    options.onStage?.("analyze");
    return collectTodos(args[0]);
  }, ["analyze"]);
  console.log(formatTodos(todos));
  return 0;
}

function version(): void {
  console.log(`🗿 workman ${VERSION}`);
}

function usage(): void {
  console.log(`🗿 workman ${VERSION} - compiler and runner

usage:
  wm                            start an interactive session
  wm <command> [args]
  wm <file.wm> [out.js]

commands:
  check <file.wm>               typecheck a module graph
  compile <file.wm> [out.js]    emit JavaScript
  compile <file.wm> --executable -o <path>
                               build a standalone executable using Deno
  compile-library <file.wm> [out.js]
                                emit an importable ES module without running main
  repl [--v2] [file.wm]         interactive session, or watch and evaluate
                                top-level bindings in <file.wm>
  repl [--v2] "code"           evaluate code, print results, and exit
  repl [--v2] preload "code"   evaluate code, then open an interactive session
  run <file.wm> [-- args...]    compile and execute with Deno
  run <name> [-- args...]       run a named command from the nearest pak.wm
  watch <file.wm> [-- args...]  run again when any module in its graph changes
  err <file.wm>                 print authored diagnostics, evidence, and compiler state
  fmt [--stdout] [--fix] <file.wm>
                                format in place; --fix inserts marked ;, {, and }
  lsp                           run the Workman language server over stdio
  problems [entrypoint.wm]      browse LSP diagnostics in a Workman TUI
                                defaults to ./main.wm, or the only .wm file here
  test [paths...] [--filter s]  run the tests in *.test.wm files (testman, a proposal)
  pakman <command> [args]       the package manager (tooling/pakman); wm pakman help
  translate --from sml <file.sml|-> [-o file.wm]
                                translate SML syntax to WM; default output is stdout
  sml <file.wm> <out-dir> [--mlton]
                                translate to SML for MLton (project.mlb); --mlton builds it
  todo <file.wm>                list errors, warnings, typed ? holes, and TODO comments
  what <file.wm>                alias for todo
  type-debug <file.wm>           print staged typechecker state on failure
  help                          show this help (-h, --help)
  version                       show the version (-v, -V, --version)

compat:
  wm <file.wm> [out.js]         same as wm compile <file.wm> [out.js]

examples:
  wm check examples/factorial.wm
  wm run examples/factorial.wm
  wm watch examples/factorial.wm
  wm repl                       start an interactive session
  wm repl --v2 scratch.wm
  wm repl "1 + 1;"
  wm repl preload 'from "./repl.wm" import *;'
  wm compile-library tooling/frontend-v2/compiler_frontend.wm frontend-v2.mjs
  wm run app.wm -- arg1 arg2
  wm fmt scratch.wm

notes:
  JS FFI uses Deno under the hood. Runtime permissions come from the wm launcher.`);
}
