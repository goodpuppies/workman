import { resolveProgramBindingFacts } from "./binding_facts.ts";
import { basisStructureId, standardValueId } from "./compiler_semantics.ts";
import { CompilerIdAllocator, type ValueId } from "./ids.ts";
import type { SemanticOccurrenceTarget, SemanticSourceLocation } from "./module_interface.ts";
import { moduleId } from "./module_id.ts";
import { libraryValueDefinitions } from "./program_analysis.ts";
import { isAutoOpened, libraryGraph, loadStandardModules } from "./standard_library.ts";

type LibraryDefinitionIndex = Readonly<{
  values: ReadonlyMap<ValueId, SemanticSourceLocation>;
  structures: ReadonlyMap<string, SemanticSourceLocation>;
}>;

let indexPromise: Promise<LibraryDefinitionIndex> | undefined;

/**
 * Definition sites of every library module's exports, including the auto-opened modules that a
 * program reaches through the initial basis (`String.tokens`, `List.filterMap`) and so never has
 * in its own module graph. Built once per process from the already-loaded library.
 */
function libraryDefinitionIndex(): Promise<LibraryDefinitionIndex> {
  indexPromise ??= (async () => {
    const modules = await loadStandardModules(true);
    const graph = libraryGraph(modules);
    const bindings = resolveProgramBindingFacts(graph, new CompilerIdAllocator());
    const structures = new Map<string, SemanticSourceLocation>();
    for (const module of modules) {
      if (!isAutoOpened(module.path)) continue;
      structures.set(
        basisStructureId(module.alias),
        Object.freeze({
          moduleId: moduleId(module.path),
          path: module.path,
          span: { line: 1, col: 0, start: 0, end: 0 },
        }),
      );
    }
    const values = new Map(libraryValueDefinitions(graph, bindings));
    // `export from "basis/string.wm" import *` gives `std/string.wm:tokens` the Basis binder's id.
    for (const [id, node] of graph.nodes) {
      for (const [name, bindingId] of bindings.get(id)?.exports ?? []) {
        const value = standardValueId(node.path, name) as ValueId;
        const definition = values.get(bindingId as ValueId);
        if (definition && !values.has(value)) values.set(value, definition);
      }
    }
    return Object.freeze({ values, structures });
  })();
  indexPromise.catch(() => indexPromise = undefined);
  return indexPromise;
}

/** Library definition of a target the project snapshot could not place, if it has one. */
export async function libraryDefinitionForTarget(
  target: SemanticOccurrenceTarget,
): Promise<SemanticSourceLocation | undefined> {
  if (target.kind !== "value" && target.kind !== "structure") return undefined;
  const id = String(target.id);
  if (!id.startsWith("standard-value:") && !id.startsWith("basis-structure:")) return undefined;
  const index = await libraryDefinitionIndex();
  return target.kind === "value"
    ? index.values.get(target.id as ValueId)
    : index.structures.get(id);
}
