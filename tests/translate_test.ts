import { assertEquals, assertStringIncludes } from "@std/assert";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const example =
  `fun indexOfFirst (a : Int64.int) (xs : (Int64.int * Int64.int) list) : Int64.int option =
    let
        fun loop _ [] = NONE
          | loop idx ((x, _) :: rest) =
                if x = a then SOME idx
                else loop (idx + 1) rest
    in
        loop 0 xs
    end
`;

async function wm(args: string[], cwd: string, input?: string, backend = "js") {
  const child = new Deno.Command(Deno.execPath(), {
    args: ["run", "-A", cli, ...args],
    cwd,
    env: { WM_SML_TRANSLATOR: backend },
    stdin: input === undefined ? "null" : "piped",
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  if (input !== undefined) {
    const writer = child.stdin.getWriter();
    await writer.write(new TextEncoder().encode(input));
    await writer.close();
  }
  const output = await child.output();
  return {
    code: output.code,
    stdout: new TextDecoder().decode(output.stdout),
    stderr: new TextDecoder().decode(output.stderr),
  };
}

Deno.test("wm translate's automatic backend agrees with the JavaScript translator", async () => {
  const directory = await Deno.makeTempDir({ prefix: "wm-translate-test-" });
  try {
    const args = ["translate", "--from", "sml", "-"];
    const js = await wm(args, directory, example);
    const automatic = await wm(args, directory, example, "auto");
    assertEquals(js.code, 0, js.stderr);
    assertEquals(automatic.code, 0, automatic.stderr);
    assertEquals(automatic.stdout, js.stdout);
  } finally {
    await Deno.remove(directory, { recursive: true });
  }
});

Deno.test("wm translate imports nested fun, curried clauses and mutual recursion as runnable WM", async () => {
  const directory = await Deno.makeTempDir({ prefix: "wm-translate-test-" });
  try {
    await Deno.writeTextFile(
      join(directory, "index.sml"),
      example + `
fun choose _ 0 = 11 | choose 7 n = 22 | choose _ _ = 33
fun even (n : int) = if n = 0 then true else odd (n - 1)
and odd (n : int) = if n = 0 then false else even (n - 1)
`,
    );
    const translated = await wm(["translate", "--from", "sml", "index.sml"], directory);
    assertEquals(translated.code, 0, translated.stderr);
    assertStringIncludes(translated.stdout, "Int64.Int");
    await Deno.writeTextFile(
      join(directory, "index.wm"),
      translated.stdout + `
let partial = choose(0);
let _ = if (indexOfFirst(7)([(7, 0)]) == Some(0) &&
  indexOfFirst(7)([(1, 0), (7, 2), (7, 3)]) == Some(1) &&
  indexOfFirst(7)([(1, 0)]) == None && indexOfFirst(7)([]) == None &&
  partial(1) == 33 && choose(7)(1) == 22 && choose(8)(0) == 11 && even(10) && odd(9)) {
  print("ok")
} else { print("bad") };
`,
    );
    const run = await wm(["run", "index.wm"], directory);
    assertEquals(run.code, 0, run.stderr);
    assertEquals(run.stdout.trim(), "ok");
  } finally {
    await Deno.remove(directory, { recursive: true });
  }
});

Deno.test("wm translate accepts stdin and writes -o only after successful translation", async () => {
  const directory = await Deno.makeTempDir({ prefix: "wm-translate-test-" });
  try {
    const translated = await wm(
      ["translate", "--from", "sml", "-", "-o", "index.wm"],
      directory,
      example,
    );
    assertEquals(translated.code, 0, translated.stderr);
    assertEquals(translated.stdout, "");
    const saved = await Deno.readTextFile(join(directory, "index.wm"));
    assertStringIncludes(saved, "let rec indexOfFirst");
    const bad = await wm(
      ["translate", "--from", "sml", "-", "-o", "index.wm"],
      directory,
      "fun f x = x | different x = x",
    );
    assertEquals(bad.code, 1);
    assertStringIncludes(bad.stderr, "function clauses must use the same name");
    assertEquals(await Deno.readTextFile(join(directory, "index.wm")), saved);
    const arity = await wm(
      ["translate", "--from", "sml", "-"],
      directory,
      "fun f x = x | f x y = y",
    );
    assertEquals(arity.code, 1);
    assertStringIncludes(arity.stderr, "same number of arguments");
    const unsupported = await wm(["translate", "--from", "sml", "-"], directory, "exception Bad");
    assertEquals(unsupported.code, 1);
    assertStringIncludes(unsupported.stderr, "exceptions are not part of SubsetML");
    const invalid = await wm(["translate", "--from", "unknown", "-"], directory);
    assertEquals(invalid.code, 2);
  } finally {
    await Deno.remove(directory, { recursive: true });
  }
});
