import { assertEquals, assertRejects } from "@std/assert";
import { checkSource, compile } from "../src/compiler.ts";
import { expectBinding } from "./type_helpers.ts";
const fixture = new URL("./fixtures/ffi_numeric_arguments.ts", import.meta.url).pathname;

Deno.test("JS number arguments accept WM numeric types while ordinary calls stay strict", async () => {
  for (
    const type of [
      "Int32",
      "Int64",
      "Word8.Word",
      "Word16.Word",
      "Word32.Word",
      "Word64.Word",
      "Real32.Real",
      "Real64",
    ]
  ) {
    await checkSource(`from js.global("Math") import { abs };
let value: ${type} = 7;
let result = abs(value);`);
  }
  const inferred = await checkSource(`from js.global("Math") import { abs };
let call = (value: Int64) => { abs(value) };
let value: Int64 = 7;
let result = call(value);`);
  expectBinding(inferred.env, "value", { type: "Int64.Int", vars: 0 });
  await assertRejects(() =>
    checkSource(`let take = (value: Real64) => { value };
let value: Int64 = 7; let bad = take(value);`)
  );
  await assertRejects(() =>
    checkSource(`from js.global("Math") import { abs }; let bad = abs("text");`)
  );
});

Deno.test("numeric adapters cover callbacks containers Tasks and unsafe calls", async () => {
  const path = await Deno.makeTempFile({ suffix: ".mjs" });
  try {
    await Deno.writeTextFile(
      path,
      await compile(`
from js.module("${fixture}") import { echo, count, echoLater, callback, array, optional };
from js.module("${fixture}") import unsafe { echo as unsafeEcho };
let main = () => {
  let wide: Int64 = 12;
  let inexact: Int64 = 9007199254740993;
  print(callback(() => { wide }) :> Result.debug);
  print(array(Js.Array.fromList([wide])) :> Result.debug);
  print(optional(Some(wide)) :> Result.debug);
  print(optional(None) :> Result.debug);
  match(echo(inexact)) { Err(_) => { print("rejected") }, Ok(_) => { Panic "rounded" } };
  print(count() :> Result.debug);
  print(unsafeEcho(wide));
  echoLater(inexact) :> Task.map((_) => { Panic "rounded task" })
    :> Task.recover((_) => { print("task rejected"); 0 })
};`),
    );
    const result = await new Deno.Command(Deno.execPath(), { args: ["run", "-A", path] }).output();
    assertEquals(result.code, 0, new TextDecoder().decode(result.stderr));
    assertEquals(
      new TextDecoder().decode(result.stdout).trim(),
      "12\n12\n12\n-1\nrejected\n0\n12\ntask rejected",
    );
    await Deno.writeTextFile(
      path,
      await compile(`from js.module("${fixture}") import unsafe { echo };
let main = () => { echo((9007199254740993: Int64)); };`),
    );
    const unsafe = await new Deno.Command(Deno.execPath(), { args: ["run", "-A", path] }).output();
    assertEquals(unsafe.code === 0, false);
    assertEquals(new TextDecoder().decode(unsafe.stderr).includes("PrecisionLoss"), true);
  } finally {
    await Deno.remove(path);
  }
});

Deno.test("JS numeric adapters convert exactly and catch precision loss before invoking JS", async () => {
  const path = await Deno.makeTempFile({ suffix: ".mjs" });
  try {
    await Deno.writeTextFile(
      path,
      await compile(`
from js.global("Math") import { abs };
from js.module("node:buffer") import { Buffer };
let main = () => {
  let exact: Int64 = 9007199254740992;
  let inexact: Int64 = 9007199254740993;
  let maximum: Word64.Word = 18446744073709551615;
  print(abs(exact) :> Result.debug);
  match(abs(inexact)) { Err(_) => { print("precision rejected") }, Ok(_) => { Panic "rounded" } };
  match(abs(maximum)) { Err(_) => { print("word precision rejected") }, Ok(_) => { Panic "rounded word" } };
  let buffer = Buffer.alloc((4: Int64)) :> Result.debug;
  let _ = buffer :> .writeUInt8((42: Word64.Word), (0: Int64)) :> Result.debug;
  print(buffer :> .readUInt8((0: Int64)) :> Result.debug);
};`),
    );
    const result = await new Deno.Command(Deno.execPath(), { args: ["run", "-A", path] }).output();
    assertEquals(result.code, 0, new TextDecoder().decode(result.stderr));
    assertEquals(
      new TextDecoder().decode(result.stdout).trim(),
      "9007199254740992\nprecision rejected\nword precision rejected\n42",
    );
  } finally {
    await Deno.remove(path);
  }
});
