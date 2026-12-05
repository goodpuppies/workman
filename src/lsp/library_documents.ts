import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { librarySources } from "../generated/assets.ts";
import { workmanCache } from "../user_paths.ts";

const documentPaths = new Map<string, Promise<string>>();

/** Whether `path` names an embedded library module (`std/list.wm`, `subml-basis/…`). */
export function isLibraryPath(path: string): boolean {
  return Object.hasOwn(librarySources, path);
}

/** The embedded source the compiler analyzed for a library module. */
export function librarySource(path: string): string | undefined {
  return isLibraryPath(path) ? librarySources[path] : undefined;
}

/**
 * A file an editor can open for a library module, so navigation reaches std and the Basis.
 *
 * Library modules are embedded in the compiler and their paths (`std/list.wm`) are relative to
 * the compiler's own checkout, not to the user's workspace. A development checkout whose file still
 * matches the embedded text is used directly. Otherwise, as for an installed binary, the whole
 * embedded library is written read-only under the Workman cache, keyed by the hash of all of it.
 * Offsets stay exact, and a library file opened from there analyzes like any other document: its
 * relative imports (`./list.wm`) find their siblings, so hover and go-to-definition work inside it.
 * (Deno serves its libraries as `deno:` virtual documents instead, but that needs a client
 * extension; plain files work in every editor.)
 */
export function libraryDocumentPath(path: string): Promise<string> {
  let resolved = documentPaths.get(path);
  if (!resolved) {
    resolved = materializeLibraryDocument(path);
    documentPaths.set(path, resolved);
    resolved.catch(() => documentPaths.delete(path));
  }
  return resolved;
}

/** Exported for tests: `checkout` and `cacheRoot` default to this compiler's own. */
export async function materializeLibraryDocument(
  path: string,
  checkout: string | null = checkoutPath(path),
  cacheRoot: string = workmanCache(),
): Promise<string> {
  if (checkout !== null && await readText(checkout) === librarySources[path]) return checkout;
  return join(await libraryTree(cacheRoot), ...path.split("/"));
}

const libraryTrees = new Map<string, Promise<string>>();

function libraryTree(cacheRoot: string): Promise<string> {
  let tree = libraryTrees.get(cacheRoot);
  if (!tree) {
    tree = writeLibraryTree(cacheRoot);
    libraryTrees.set(cacheRoot, tree);
    tree.catch(() => libraryTrees.delete(cacheRoot));
  }
  return tree;
}

async function writeLibraryTree(cacheRoot: string): Promise<string> {
  const entries = Object.entries(librarySources).sort(([left], [right]) =>
    left < right ? -1 : left > right ? 1 : 0
  );
  const encoded = new TextEncoder().encode(
    entries.map(([path, source]) => `${path}\0${source}\0`).join(""),
  );
  const hash = await crypto.subtle.digest("SHA-256", encoded);
  const key = Array.from(new Uint8Array(hash).slice(0, 8), (byte) =>
    byte.toString(16).padStart(2, "0")).join("");
  const parent = join(cacheRoot, "library");
  const tree = join(parent, key);
  if (await exists(tree)) return tree;
  // Built aside and renamed into place, so a tree that exists is complete even when several
  // language servers race to write it.
  await Deno.mkdir(parent, { recursive: true });
  const staging = await Deno.makeTempDir({ dir: parent, prefix: `.${key}-` });
  try {
    for (const [path, source] of entries) {
      const target = join(staging, ...path.split("/"));
      await Deno.mkdir(join(target, ".."), { recursive: true });
      await Deno.writeTextFile(target, source);
      try {
        // Edits here would never reach the compiler, which reads the embedded copy.
        await Deno.chmod(target, 0o444);
      } catch {
        // Windows has no POSIX modes; the file stays writable there.
      }
    }
    await Deno.rename(staging, tree);
  } catch (error) {
    await Deno.remove(staging, { recursive: true }).catch(() => {});
    if (!await exists(tree)) throw error;
  }
  return tree;
}

function checkoutPath(path: string): string | null {
  const url = new URL(`../../${path}`, import.meta.url);
  return url.protocol === "file:" ? fileURLToPath(url) : null;
}

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch {
    return false;
  }
}

async function readText(path: string): Promise<string | undefined> {
  try {
    return await Deno.readTextFile(path);
  } catch {
    return undefined;
  }
}
