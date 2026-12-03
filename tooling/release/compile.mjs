import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createRequire } from "node:module";
const run = promisify(execFile);
const { resolveCommand } = createRequire(import.meta.url)("../../bin/resolve.cjs");

export async function compileWorkman(path, options = {}) {
  try {
    const invocation = options.compilerPath
      ? { command: options.compilerPath, args: [] }
      : resolveCommand();
    const { stdout } = await run(invocation.command, [
      ...invocation.args,
      "compile-library-json",
      path,
    ], {
      maxBuffer: 64 * 1024 * 1024,
      timeout: 60_000,
    });
    return JSON.parse(stdout);
  } catch (error) {
    throw new Error(`Workman compilation failed for ${path}\n${error.stderr || error.message}`, {
      cause: error,
    });
  }
}
