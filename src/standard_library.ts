import type { ImportClause, Module } from "./ast.ts";
import type { ModuleGraph } from "./module_graph.ts";
import { posix } from "node:path";
import { libraryJsSources, librarySources } from "./generated/assets.ts";
import type { InferModuleOptions, InferResult, InitialImport } from "./infer.ts";
import { analyzeModuleGraph, type StagedAnalysisOptions } from "./staged_analysis.ts";
import {
  cloneTypeEnv,
  knownTypeInfos,
  markLibraryTypes,
  registerLibraryDiagnosticNames,
} from "./types.ts";
import { parseCompilerModule } from "./compiler_frontend.ts";
import { type ModuleId, moduleId, type ModuleMap } from "./module_id.ts";
import { BASIS_PROFILES, initialBasis } from "./initial_basis.ts";
import { modifiedStaticEnv, type StaticEnv, staticEnv } from "./infer/environment.ts";
import { standardValueId } from "./compiler_semantics.ts";
import { LIBRARY_JS_SCHEME, resolveLibraryJsModuleSpecifiers } from "./js_module_specifier.ts";
import {
  LIBRARY_PERVASIVE_TYPES,
  LIBRARY_PERVASIVES,
  pervasiveSourceName,
} from "./library_pervasives.ts";
import { libraryImport } from "./host_modules.ts";
import { inheritSchemeSource } from "./infer/provenance.ts";
import {
  isAutoOpened as sharedIsAutoOpened,
  isLoadedOnDemand as sharedIsLoadedOnDemand,
  moduleAlias,
} from "./module_scope.wm";

export type StandardModule = {
  path: string;
  source: string;
  alias: string;
  clauses: ImportClause[];
  module: Module;
};

export type LoadedStandardModule = StandardModule & {
  result: InferResult;
};

let standardLibraryPromise: Promise<InitialImport[]> | undefined;
let standardModulesPromise: Promise<LoadedStandardModule[]> | undefined;
let onDemandModulesPromise: Promise<LoadedStandardModule[]> | undefined;

export type LibraryLoadObserver = Pick<StagedAnalysisOptions, "onTiming" | "afterStep"> & {
  onParsed?: (done: number, total: number) => void;
};
let libraryLoadObserver: LibraryLoadObserver | undefined;

/** Watches the one analysis of the library in this process, for startup progress. */
export function observeLibraryLoad(observer: LibraryLoadObserver | undefined): void {
  libraryLoadObserver = observer;
}

export function loadStandardLibrary(): Promise<InitialImport[]> {
  standardLibraryPromise ??= loadStandardLibraryUncached();
  return standardLibraryPromise;
}

export async function standardInferOptions(includePrelude = true): Promise<InferModuleOptions> {
  if (!includePrelude) return {};
  return {
    initialImports: await loadStandardLibrary(),
  };
}

async function loadStandardLibraryUncached(): Promise<InitialImport[]> {
  const out: InitialImport[] = [];
  for (const module of await loadStandardModules()) {
    if (isAutoOpened(module.path)) {
      for (const clause of module.clauses) {
        out.push({ clause, result: module.result, standard: true });
      }
    }
    const bindings = [...LIBRARY_PERVASIVES, ...LIBRARY_PERVASIVE_TYPES].filter((binding) =>
      binding.modulePath === module.path
    );
    if (bindings.length > 0) {
      out.push({
        clause: {
          kind: "Named",
          specs: bindings.map((binding) => ({
            name: pervasiveSourceName(binding),
            alias: binding.name,
          })),
        },
        result: module.result,
        standard: true,
      });
    }
  }
  return out;
}

/**
 * `std/` modules and the public SubsetML Basis modules (`subml-basis/subset_*.wm`) are opened as
 * namespaces in every program. A Basis module that a std module of the same name extends is
 * opened through that std module instead (markdown/basis-authority-plan.md). The Basis's host
 * adapters and the host helper modules (`host/js/`, BD17) are never opened implicitly. The rule is
 * SubsetML's `WmModuleScope.isAutoOpened` (src/module_scope.wm).
 */
export function isAutoOpened(
  path: string,
  sources: Readonly<Record<string, string>> = librarySources,
): boolean {
  return sharedIsAutoOpened(path, libraryPaths(sources));
}

const libraryPathLists = new WeakMap<Readonly<Record<string, string>>, string[]>();

function libraryPaths(sources: Readonly<Record<string, string>>): string[] {
  let paths = libraryPathLists.get(sources);
  if (!paths) libraryPathLists.set(sources, paths = Object.keys(sources));
  return paths;
}

/**
 * Library modules inferred only for a program that imports one of them (`"pakman/…"`, `"testman/…"`), so other
 * programs don't pay for them at startup. They may import any other library module.
 */
export function isLoadedOnDemand(path: string): boolean {
  return sharedIsLoadedOnDemand(path);
}

const onDemandModuleIds = new Set(
  Object.keys(librarySources).filter(isLoadedOnDemand).map((path) => moduleId(path)),
);

/** Whether `graph` contains or imports a library module that is loaded on demand. */
export function reachesOnDemandLibrary(graph: ModuleGraph): boolean {
  return [...graph.nodes.values()].some((node) =>
    onDemandModuleIds.has(node.id) ||
    node.imports.some((edge) => onDemandModuleIds.has(edge.target))
  );
}

/**
 * Results of the library modules by module id, for import edges that name a library module
 * (`js.host`) from a graph that does not contain it.
 */
export async function libraryImportResults(onDemand = false): Promise<ModuleMap<InferResult>> {
  return new Map(
    (await loadStandardModules(onDemand)).map((module) => [moduleId(module.path), module.result]),
  );
}

/**
 * The analyzed library: every module except those loaded on demand, plus those when `onDemand`.
 * The on-demand modules are analyzed against the results of the others, so a program sees one
 * analysis of each library module either way.
 */
export function loadStandardModules(onDemand = false): Promise<LoadedStandardModule[]> {
  standardModulesPromise ??= loadLibraryModules(
    Object.fromEntries(Object.entries(librarySources).filter(([path]) => !isLoadedOnDemand(path))),
  );
  if (!onDemand) return standardModulesPromise;
  onDemandModulesPromise ??= standardModulesPromise.then(loadOnDemandModules);
  return onDemandModulesPromise;
}

export async function standardRuntimeGraph(onDemand = false): Promise<{
  graph: ModuleGraph;
  results: ModuleMap<InferResult>;
  namespaces: {
    id: ModuleId;
    path: string;
    publicName: string;
    /** Reached only through an explicit import edge, never bound as a global namespace. */
    importOnly: boolean;
    emitName: string;
    hostMembers: string[];
    sourceMembers: string[];
  }[];
}> {
  const modules = await loadStandardModules(onDemand);
  const graph = libraryGraph(modules);
  const ids = new Map(modules.map((module) => [module.path, moduleId(module.path)]));
  const hostStructures = initialBasis(BASIS_PROFILES.default).instantiate().environment.strEnv;
  return {
    graph,
    results: new Map(modules.map((module) => [ids.get(module.path)!, module.result])),
    namespaces: modules.map((module) => ({
      id: ids.get(module.path)!,
      path: module.path,
      publicName: module.alias,
      importOnly: !isAutoOpened(module.path),
      emitName: libraryEmitName(module),
      hostMembers: [
        ...((isAutoOpened(module.path) ? hostStructures.get(module.alias) : undefined)?.valEnv
          .keys() ?? []),
      ]
        .filter((name) => !module.result.exports.has(name)),
      sourceMembers: [...module.result.exports.keys()],
    })),
  };
}

/**
 * Add the library modules to a program graph as ordinary nodes, so whole-program analysis
 * (bindings, nominal facts, patterns, elaboration) sees library declarations exactly as it sees a
 * user import. Programs whose modules all opt out of the prelude are returned unchanged.
 *
 * Library modules are placed after the program's modules. Emitted module definitions are
 * requested explicitly and do not depend on this order; what it decides is identity allocation,
 * so the program's binding, type and constructor ids do not shift when the library changes. The
 * exception is a library module the program imports explicitly (`js.host`): it and its own imports
 * come first, since whole-program passes visit a module's imports before the module.
 */
export async function withStandardLibrary(
  graph: ModuleGraph,
  results: ModuleMap<InferResult>,
): Promise<{ graph: ModuleGraph; results: ModuleMap<InferResult> }> {
  if (!usesStandardLibrary(graph)) return { graph, results };
  return mergeLibraryGraph(
    graph,
    results,
    await standardRuntimeGraph(reachesOnDemandLibrary(graph)),
  );
}

export function usesStandardLibrary(graph: ModuleGraph): boolean {
  return [...graph.nodes.values()].some((node) =>
    node.module.prelude !== "none" ||
    node.imports.some((edge) => libraryImport(edge.specifier) !== undefined)
  );
}

/** The synchronous half of `withStandardLibrary`, for callers that already hold the library. */
export function mergeLibraryGraph(
  graph: ModuleGraph,
  results: ModuleMap<InferResult>,
  library: { graph: ModuleGraph; results: ModuleMap<InferResult> },
): { graph: ModuleGraph; results: ModuleMap<InferResult> } {
  if (!usesStandardLibrary(graph)) return { graph, results };
  if (graph.order.some((id) => library.graph.nodes.has(id))) return { graph, results };
  const imported = new Set<ModuleId>();
  const visit = (id: ModuleId) => {
    const node = library.graph.nodes.get(id);
    if (!node || imported.has(id)) return;
    imported.add(id);
    node.imports.forEach((edge) => visit(edge.target));
  };
  for (const node of graph.nodes.values()) node.imports.forEach((edge) => visit(edge.target));
  const first = library.graph.order.filter((id) => imported.has(id));
  const rest = library.graph.order.filter((id) => !imported.has(id));
  return {
    graph: {
      entry: graph.entry,
      order: [...first, ...graph.order, ...rest],
      nodes: new Map([...library.graph.nodes, ...graph.nodes]),
    },
    results: new Map([...library.results, ...results]),
  };
}

/** The program's own modules: `graph` and `results` without the nodes `withStandardLibrary` added. */
export async function withoutStandardLibrary(
  graph: ModuleGraph,
  results: ModuleMap<InferResult>,
): Promise<{ graph: ModuleGraph; results: ModuleMap<InferResult> }> {
  if (!usesStandardLibrary(graph)) return { graph, results };
  const library = (await standardRuntimeGraph(reachesOnDemandLibrary(graph))).graph.nodes;
  if (!graph.order.some((id) => library.has(id))) return { graph, results };
  const order = graph.order.filter((id) => !library.has(id));
  return {
    graph: {
      entry: graph.entry,
      order,
      nodes: new Map(order.map((id) => [id, graph.nodes.get(id)!])),
    },
    results: new Map(order.flatMap((id) => results.has(id) ? [[id, results.get(id)!]] : [])),
  };
}

/**
 * Infer library sources (by default the generated library) through the same staged pipeline as a
 * program, so library modules get the FFI elaboration their JavaScript primitive imports need.
 * Library modules see the initial basis and their own imports, never the library's initial imports.
 * Exported so tests can supply sources.
 */
export async function loadLibraryModules(
  sources: Readonly<Record<string, string>> = librarySources,
  jsSources: Readonly<Record<string, string>> = libraryJsSources,
): Promise<LoadedStandardModule[]> {
  return analyzeLibraryModules(await discoverStandardModules(sources, jsSources));
}

/** `loaded` followed by the on-demand library modules, analyzed against `loaded`. */
async function loadOnDemandModules(
  loaded: LoadedStandardModule[],
): Promise<LoadedStandardModule[]> {
  const sources = Object.entries(librarySources).filter(([path]) => isLoadedOnDemand(path));
  const modules = await discoverStandardModules(
    Object.fromEntries(sources),
    libraryJsSources,
    new Set(loaded.map((module) => module.path)),
  );
  const external = new Map(loaded.map((module) => [moduleId(module.path), module.result]));
  return [...loaded, ...await analyzeLibraryModules(modules, external)];
}

async function analyzeLibraryModules(
  modules: StandardModule[],
  externalResults: ModuleMap<InferResult> = new Map(),
): Promise<LoadedStandardModule[]> {
  const graph = libraryGraph(modules);
  const results = await analyzeModuleGraph(graph, {
    inferOptions: {},
    externalResults,
    onTiming: libraryLoadObserver?.onTiming,
    afterStep: libraryLoadObserver?.afterStep,
  });
  for (const module of modules) {
    const result = results.get(moduleId(module.path));
    if (result) markLibraryTypes(knownTypeInfos(result.typeEnv));
  }
  // Prefer public std re-exports over the underlying Basis module's implementation namespace.
  for (
    const module of [...modules].sort((a, b) =>
      Number(b.path.startsWith("std/")) - Number(a.path.startsWith("std/"))
    )
  ) {
    const result = results.get(moduleId(module.path));
    if (result) registerLibraryDiagnosticNames(module.alias, result.exportedStructure.tyEnv);
  }
  return modules.map((module) => {
    const id = moduleId(module.path);
    return composeInitialStructure({
      ...module,
      module: graph.nodes.get(id)!.module,
      result: results.get(id)!,
    });
  });
}

/**
 * Module graph of the library alone, in import order. Each call builds fresh nodes. Imports may
 * name library modules outside `modules`, analyzed earlier.
 */
export function libraryGraph(modules: readonly StandardModule[]): ModuleGraph {
  const ids = new Map(modules.map((module) => [module.path, moduleId(module.path)]));
  return {
    entry: ids.get(modules.at(-1)?.path ?? "") ?? moduleId("std/monad.wm"),
    order: modules.map((module) => ids.get(module.path)!),
    nodes: new Map(modules.map((module) => [ids.get(module.path)!, {
      id: ids.get(module.path)!,
      path: module.path,
      source: module.source,
      module: module.module,
      imports: module.module.decls.flatMap((decl) =>
        decl.kind === "ImportDecl"
          ? [{
            referrer: ids.get(module.path)!,
            specifier: decl.path,
            specifierNode: decl.pathNode ?? decl.node,
            target: moduleId(standardImportPath(module.path, decl.path)),
            path: standardImportPath(module.path, decl.path),
            clause: decl.clause,
          }]
          : []
      ),
      emitName: libraryEmitName(module),
    }])),
  };
}

/**
 * Overlay an auto-opened library module's exports on the initial-basis structure of the same name,
 * as `structure List = struct open List ... end` would. That structure holds only layer-0 material
 * qualified by the library's namespace: compiler-owned types (`Word8.Word`, `Word8Vector.Vector`)
 * and the pervasive constructors (`List.Cons`, `Option.Some`, `Result.Ok`). No library value is
 * defined in TypeScript any more. An import-only module is exactly what its file declares, whatever
 * its file is called.
 */
function composeInitialStructure(module: LoadedStandardModule): LoadedStandardModule {
  const source = withStandardValueIds(module.result.exportedStructure, module.path);
  const host = (isAutoOpened(module.path) || module.path.startsWith("subml-basis/subset_"))
    ? initialBasis(BASIS_PROFILES.default).instantiate().environment.strEnv.get(module.alias)
    : undefined;
  const environment = host ? modifiedStaticEnv(host, source) : source;
  return {
    ...module,
    result: {
      ...module.result,
      exportedStructure: {
        ...environment,
        adts: module.result.exportedStructure.adts,
      },
    },
  };
}

function withStandardValueIds(
  environment: StaticEnv,
  modulePath: string,
  prefix = "",
): StaticEnv {
  return staticEnv(
    new Map([...environment.strEnv].map(([name, nested]) => [
      name,
      withStandardValueIds(nested, modulePath, prefix ? `${prefix}.${name}` : name),
    ])),
    cloneTypeEnv(environment.tyEnv),
    new Map([...environment.valEnv].map(([name, scheme]) => {
      const qualified = prefix ? `${prefix}.${name}` : name;
      const exported = { ...scheme, valueId: standardValueId(modulePath, qualified) };
      inheritSchemeSource(scheme, exported);
      return [name, exported];
    })),
  );
}

/**
 * The JavaScript binding of a library module. Auto-opened modules share one namespace of aliases;
 * an import-only module is bound by whoever imports it, so its binding comes from its path
 * (`subml-basis/subset_won.wm` is `__wm_lib_subml_basis_subset_won`).
 */
function libraryEmitName(module: { path: string; alias: string }): string {
  return isAutoOpened(module.path)
    ? `__wm_std_${module.alias}`
    : `__wm_lib_${module.path.replace(/\.wm$/, "").replace(/[^A-Za-z0-9]/g, "_")}`;
}

/**
 * Namespace alias of a library module, derived from its snake_case file name:
 * `std/list.wm` defines `List`, `std/word8_vector.wm` defines `Word8Vector` and the Basis module
 * `subml-basis/subset_string_cvt.wm` defines `StringCvt` (`subset_os.wm` is SML's `OS`).
 */
export function libraryModuleAlias(path: string): string {
  return moduleAlias(path);
}

/**
 * Parse library sources (by default the generated library) and order the modules so that imports
 * come first. Exported so tests can supply sources without regenerating assets.
 */
export async function discoverStandardModules(
  sources: Readonly<Record<string, string>> = librarySources,
  jsSources: Readonly<Record<string, string>> = libraryJsSources,
  /** Paths of library modules already loaded, which `sources` may import. */
  loaded: ReadonlySet<string> = new Set(),
): Promise<StandardModule[]> {
  // One at a time: parsing is CPU work, and a watcher needs to see each module finish.
  const entries = Object.entries(sources);
  const modules: StandardModule[] = [];
  for (const [path, source] of entries) {
    const alias = libraryModuleAlias(path);
    const parsed = await parseCompilerModule(source, {}, path);
    modules.push({
      path,
      source,
      alias,
      clauses: [{ kind: "Namespace", alias }],
      module: resolveLibraryJsModuleSpecifiers(parsed, path),
    });
    libraryLoadObserver?.onParsed?.(modules.length, entries.length);
    await libraryLoadObserver?.afterStep?.();
  }
  const byAlias = new Map<string, string>();
  for (const module of modules) {
    // Only auto-opened modules are bound by alias; import-only ones are named by their importer.
    const opened = isAutoOpened(module.path, sources);
    const existing = opened ? byAlias.get(module.alias) : undefined;
    if (existing) {
      throw new Error(
        `library modules ${existing} and ${module.path} both define namespace ${module.alias}`,
      );
    }
    if (opened) byAlias.set(module.alias, module.path);
    for (const decl of module.module.decls) {
      if (decl.kind !== "JsImportDecl" || decl.target.kind !== "JsModule") continue;
      const { specifier } = decl.target;
      if (!specifier.startsWith(LIBRARY_JS_SCHEME)) continue;
      const path = specifier.slice(LIBRARY_JS_SCHEME.length);
      if (!(path in jsSources)) {
        throw new Error(`library module ${module.path} imports missing JavaScript file ${path}`);
      }
    }
  }
  return orderByImports(modules, loaded);
}

/**
 * Depth-first topological order over library imports. Modules are visited in path order, so the
 * result is deterministic and independent of how the sources were enumerated.
 */
function orderByImports(modules: StandardModule[], loaded: ReadonlySet<string>): StandardModule[] {
  const byPath = new Map(modules.map((module) => [module.path, module]));
  const state = new Map<string, "visiting" | "done">();
  const ordered: StandardModule[] = [];
  const visit = (module: StandardModule, chain: string[]) => {
    const current = state.get(module.path);
    if (current === "done") return;
    if (current === "visiting") {
      throw new Error(`library import cycle: ${[...chain, module.path].join(" -> ")}`);
    }
    state.set(module.path, "visiting");
    for (const decl of module.module.decls) {
      if (decl.kind !== "ImportDecl") continue;
      const target = standardImportPath(module.path, decl.path);
      const imported = byPath.get(target);
      if (!imported && loaded.has(target)) continue;
      if (!imported) {
        throw new Error(`library module ${module.path} imports missing library module ${target}`);
      }
      visit(imported, [...chain, module.path]);
    }
    state.set(module.path, "done");
    ordered.push(module);
  };
  for (const path of [...byPath.keys()].sort()) visit(byPath.get(path)!, []);
  return ordered;
}

function standardImportPath(from: string, specifier: string): string {
  return libraryImport(specifier)?.path ??
    posix.normalize(posix.join(posix.dirname(from), specifier));
}
