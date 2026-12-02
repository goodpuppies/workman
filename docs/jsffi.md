# JavaScript FFI

wm can call JavaScript and TypeScript-declared APIs directly from Workman. The goal is a small
FFI surface that feels close to JavaScript while keeping the Workman core ML-shaped.

This document describes the current user-facing FFI.

TypeScript `number` reflects as `Real64`. An existing `Int32` value can be passed to a JS number
parameter, and `Int32` receivers support JavaScript Number methods. Returned numbers remain
`Real64`; ordinary WM calls do not implicitly convert between integer and real values. See
[numeric literals](numbers.md) for contextual typing and declaration-level defaults.

## Import Forms

Import from a JavaScript global object:

```wm
from js.global("Math") import { max, floor };
from js.global("Math") import * as Math;
```

Import from the root JS global object:

```wm
from js.global import { URL, Response };
```

Import from a JS module:

```wm
from js.module("node:crypto") import { createHash };
from js.module("node:fs") import { createReadStream };
```

Rename imports:

```wm
from js.global("Math") import { max as jsmax };
```

Import from a nested global object with a dotted path. Functions imported this way stay bound to
their owner, so methods like `Deno.stdout.isTerminal` keep their `this`:

```wm
from js.global("Deno.env") import { get as getEnv };
from js.global("Deno.stdout") import unsafe { isTerminal: Void -> Bool };
```

Import a value that is not a function. A safe value import is read once, when the module loads,
and has type `Result<T, Js.Error>`; an unsafe one is the plain value:

```wm
from js.global import { navigator };                              -- navigator : Result<Navigator, Js.Error>
from js.global("Deno") import unsafe { args: Js.Array<String> };  -- args : Js.Array<String>
```

Reflection does not yet find values that are members of a namespace object, such as `Math.PI`,
`Deno.args` or `Deno.pid` ("unknown JS import"; see also
`markdown/issues/global-type-reflection-misses-active-deno-declarations.md`). Until it does, import
them `unsafe` with a manual type, as `Deno.args` above.

Import JS types only:

```wm
from js.global import type { Request, Response };
```

Type-only JS imports create nominal foreign Workman types. They are useful in trusted boundary
declarations and in ordinary HM signatures once program flow already establishes that foreign type:

```wm
from js.global import type { Request };
from js.module("./request_bridge.ts") import unsafe {
  methodOf: Request -> String,
};

let method = methodOf(Panic("request"));
```

Reflected generic class and interface instances retain representable type arguments:
TypeScript `Box<number>` and `Box<string>` become distinct Workman `Box<Real64>` and
`Box<String>` types. They remain foreign nominal types; their fields and methods are
resolved through TypeScript at FFI operations. They do not become native Workman records.
Module type-only imports also retain the constructor's arity, so a type imported as
`Box` can appear as `Box<Real64>` in a checked signature.

Concrete generic calls use their inferred argument and callback types to ask
TypeScript for an instantiated signature. Native tuple callback results can therefore
flow through compatible foreign combinators without a cast. This does not add
TypeScript subtyping, variance, or general union/conditional-type inference to Workman.
Unrepresentable static arguments still need an explicit boundary. TypeScript's
`never` is preserved as the uninhabited foreign marker `JsNever` in reflected types.

Writing `req: Request` on an otherwise unresolved callback does not itself give the FFI resolver a
`Request` receiver. The annotation checks the inferred callback type; it does not create foreign
evidence. A named function's own parameter is the exception; see
[the one exception](#type-annotations-do-not-direct-ffi-reflection) below.

Import a host helper module by name:

```wm
from js.host("table") import * as Table;
from js.host("dict") import { get, set };
```

`js.host` names a Workman module that ships with the compiler, not a JavaScript file, so its clause
is an ordinary Workman import clause: no `unsafe` and no type annotations. The modules are
`dict` (`Js.Dict` maps over plain objects), `table` (`Js.Table` maps over `Map`, for hot caches),
`bytes` (binary file IO through Deno) and `debug` (`Debug.errorMessage`). They are never in scope
without the import.

`Result.debug` uses the debug host to stop on `Err`. Its runtime diagnostic includes the error
message and points to the nearest caller in your Workman code, including aliased calls and
asynchronous callbacks. It reports `runtime.result-debug`, rather than a typed hole in the library.

The FFI vocabulary needs no import whenever the target is JavaScript: the `Js.*` types,
`Js.Array.toList`/`fromList` and `Json.assert`. The compiler writes those names into the types of
JS imports itself (`Task<T, Js.Error>`, `Js.Array<T>`).

## Safe Calls and `Result`

Reflected JS imports are safe by default. A safe JS call returns:

```txt
Result<T, Js.Error>
```

Example:

```wm
from js.global("Math") import { floor };

let rounded = floor(4.8);

let value = match(rounded) {
  Ok(n) => { n },
  Err(_) => { -1 },
};
```

This is intentionally explicit: JS can throw, so Workman does not pretend the call is pure or total.

`Js.Error` is a normal matchable Workman datatype with `Js.Error(message)` and `Js.Unknown`
constructors. See [JavaScript error handling](./js-errors.md) for normalization rules, synchronous
and Task examples, and preserving JS failures in application error types.

Promise-returning JavaScript APIs become `Task<_, Js.Error>`. See [Async and Task](./async.md) for
the current Task model, including parallel collection with `Task.collectList`.

Primitive operators can flow through safe JS `Result` values, and `Result|...|` can collect several
`Result` arguments for a multi-argument function created with `via`. See
[Carrier Coercion and Tuple Lifts](./carriers.md).

## Unsafe Imports

Use `unsafe` when you want direct JS behavior without `Result` wrapping:

```wm
from js.global("console") import unsafe * as console;

let main = () => {
  console.log("hello", 42)
};
```

Unsafe imports are useful for quick scripts and stress tests. They trade explicit error handling for
ergonomics.

Manual typed unsafe imports are also supported:

```wm
from js.global("console") import unsafe {
  log: (String, Real64) -> Void
} as console;
```

## Type annotations do not direct FFI reflection

An ordinary Workman `: Type` annotation checks the type inferred by HM. It does not select a
TypeScript overload, attach foreign reflection information, refine `Js.Object`/`Js.Value`, or change
the result of a reflected call.

If FFI code only works after adding a receiver or result annotation, that normally indicates lost
reflection information or another compiler bug. The annotation must remain erasable.

**The one exception: a parameter known only by its JS members.** A function whose parameter is
used only as a JS receiver is polymorphic in that parameter. This holds for foreign objects and
JS primitives alike:

```wm
let firstPoint = (feature) => feature.loadGeometry();   -- 'a with a .loadGeometry member
let show = (x) => x :> .toString;                        -- Number? String? Bool? Date?
```

Like any polymorphic function, it has no single receiver type to reflect, even if every caller
passes the same one. Workman does not guess one from the call sites or reflect a member over
every possible JS type. Annotate the parameter with the type the function is about:

```wm
from js.module("@mapbox/vector-tile") import type { VectorTileFeature };
let firstPoint = (feature: VectorTileFeature) => feature.loadGeometry();
let show = (x: Real64) => x :> .toString;
```

Here the annotation chooses which function you are writing rather than checking an inferred type;
it is the only place an annotation supplies foreign evidence. A value that already comes from a
reflected call or property, or a literal, needs no annotation, and neither does a lambda passed
directly to a JS API that declares its parameter types.

`Json.assert` is different: it explicitly checks a genuinely dynamic value against an expected
Workman shape. An annotation may state that expected shape around the assertion, but annotations do
not become casts elsewhere.

Currently the runtime check only rejects `null` and `undefined`; it does not yet verify fields,
field types or variants, so a wrongly shaped value passes and fails later where it is used.
Validate untrusted input yourself until the structural check exists.

A manually typed JS import is also different. It declares the trusted foreign boundary signature;
it is not an annotation on an inferred Workman value.

## Manual Types

Safe imports are always reflected: Workman reads their types from TypeScript and wraps the result
in `Result<_, Js.Error>` or `Task<_, Js.Error>`. Writing a type by hand is a trusted claim about
the JavaScript side that Workman cannot check, so a manual type requires `unsafe`:

```wm
from js.global import { encodeURIComponent };                      -- safe: reflected
from js.global import unsafe { encodeURIComponent };               -- unsafe: reflected, no Result
from js.global import unsafe { encodeURIComponent: String -> String };  -- unsafe: manual type
```

A safe import with a manual type (`import { encodeURIComponent: String -> String }`) is a compile
error that names both fixes: drop the type, or add `unsafe`.

An unsafe manual type is the escape hatch when the concrete TypeScript call remains ambiguous, its
selected type cannot be represented honestly in Workman, or the declaration is not visible to
reflection.

Overloaded or generic by itself is not a reason for a manual signature. When the call arguments are
known, Workman asks TypeScript to select and instantiate the concrete call. For example, a reflected
`IterableIterator<Entry>` passed to `Array.from` should automatically produce
`Result<Js.Array<Entry>, Js.Error>`.

An unsafe manual type describes the raw JavaScript value. A `Task` is a promise of a `Result`, so
a function returning an ordinary JavaScript promise cannot be given a `Task` type by hand: the
promise resolves to the plain value, not to a `Result`. Promise-returning APIs come through
reflection, which converts them into `Task<_, Js.Error>`.

An unsafe manual import may also quantify lowercase type variables. This is the lowest-level form
of representation promise and should normally be hidden behind a typed library abstraction:

```wm
from js.global import unsafe {
  structuredClone as erase: value -> Js.Value,
  structuredClone as restore: Js.Value -> value,
};
```

An unsafe import with a manual type is an ordinary typed binding, unless the type mentions
`Js.Value` or `Js.Object` or the clause has an alias (`} as console`). Functions that call it
generalize like any other function, so a typed wrapper over a polymorphic primitive stays
polymorphic. `std/task.wm` is built this way. Undeclared nominal foreign types must be imported or
declared explicitly.

For reflected imports, `unsafe` changes error handling, not reflection precision. Do not add it to
fix inference. The polymorphic case above is different because its entire handwritten signature is
an explicit trusted representation claim. During ordinary exploration, keep the safe import and use
`Result.debug` if aborting on failure is acceptable; later replace that with a match or ordinary
`Result`/`Task` handling.

### Values a reflected call returns as `Js.Value`

When reflection cannot see a precise type, it uses `Js.Value`. A common case is a JavaScript
function that calls back into Workman and returns what the callback returned. `Promise.try` calls a
function and turns anything it throws into a rejection; testman uses it to run a test and catch a
crash. Reflection types its result as `Js.Value`, because the callback's Workman type is not visible
to TypeScript:

```wm
from js.global("Promise") import { try as attempt };

-- attempt((_) => { run() }) : Task<Js.Value, Js.Error>
-- The callback takes one argument: reflection reads Promise.try's rest parameter as one value.
```

The resolved value is whatever the callback's Task resolved to. A Task is a promise of a `Result`,
so the value is that `Result`, and `Json.assert` states it at the boundary:

```wm
attempt((_) => { run() })
  :> Task.map((value) => {
    let outcome: Result<Result<Void, String>, Js.Error> = value :> Json.assert;
    outcome
  })
```

## Shims Keep The Boundary Workman-Shaped

Reflection covers foreign APIs that map cleanly into Workman. When an API does not map cleanly, that
does not automatically mean Workman should gain the host language's corresponding feature. In
particular, a reflection failure is not by itself a reason to add foreign subtyping or reproduce a
library's complete object model.

Use a small TypeScript shim when the foreign interaction model is fundamentally incompatible with
Workman. The shim should translate that model into the values and operations the program needs, with
an interface that remains natural in functional Workman code. TypeScript checks the foreign side;
Workman checks the interface it receives.

This is an intentional part of the FFI design rather than a loss of type safety. Foreign values can
remain nominal and opaque while the operations crossing the boundary remain fully typed. Host-only
concepts stay in the shim instead of leaking into ordinary Workman programs or driving expansion of
the language.

`Js.Object` and `Js.Value` are reserved for genuinely dynamic declarations or an explicitly chosen
dynamic boundary. A value TypeScript declares as one of several different Workman types, such as
`number | string | boolean`, counts as dynamic: it reads as `Js.Value`, and `Json.assert` states
which type you expect. They are not fallback types for failed reflection. If TypeScript declares a static
shape which Workman cannot map, the FFI access remains unresolved and must be made explicit or
adapted with a shim. Replacing known structure with an opaque value would erase evidence that
Workman's type inference cannot recover; use an assertion to turn an intentionally dynamic value
back into a checked Workman shape.

When reflection fails, diagnostics distinguish a missing JavaScript member from an existing member
whose TypeScript signature Workman cannot represent. The latter diagnostic includes the reflected
signature where possible. A simple compatible TS signature that nevertheless fails to flow through
Workman is an implementation bug, not evidence that the API needs a shim or manual typing.
A missing method on a known receiver reports its name directly, such as
`JavaScript type Buffer<ArrayBuffer> has no member writeUInt64LE`, before its result can cause a
secondary type mismatch. Opaque receivers and string-indexed JavaScript types retain dynamic access.

## Deno APIs

Deno globals live under `Deno`:

```wm
from js.global("Deno") import { readTextFile };

let main = () => {
  readTextFile("examples/data.txt")
    :> Task.map((text) => { print(text) })
    :> Task.recover((_) => { print("could not read file") })
};
```

For serving HTTP:

```wm
from js.global("Deno") import unsafe { serve };
from js.global import unsafe { Response };
from js.global import type { Request };

let handler = (req: Request, info: Js.Object) => {
  Response.new("hello", JSON{ status: 200 })
};

let main = () => {
  serve(handler)
};
```

Run programs with the permissions the underlying JS APIs need:

```sh
deno task wm run examples/server/deno.wm
```

or directly:

```sh
deno run --allow-read --allow-write --allow-run --allow-env --allow-net src/main.ts run examples/server/deno.wm
```

## Module Metadata

JavaScript's lexical `import.meta` object is available through `js.meta`:

```wm
from js.global import unsafe { URL };
from js.meta import { url, main, filename, dirname, resolve };

let assetPath = URL.new("./assets/data.txt", url) :> .pathname;
```

`url` is emitted as a direct access to the generated ES module's literal `import.meta.url`. It is
not rewritten to the original Workman source path. The built-in metadata members have these types:

```txt
url      : String
main     : Bool
filename : Option<String>
dirname  : Option<String>
resolve  : String -> String
```

Because these are lexical module values rather than calls across an arbitrary JavaScript boundary,
they are imported directly rather than wrapped in `Result`.

## Node APIs

Use `js.module(...)` for Node built-ins:

```wm
from js.module("node:crypto") import { createHash };

let main = () => {
  match(createHash("sha256")) {
    Ok(hash) => {
      print("created hash")
    },
    Err(_) => {
      print("could not create hash")
    },
  }
};
```

Node-style streams can use reflected receiver methods:

```wm
from js.module("node:fs") import { createReadStream };
from js.global("console") import * as console;

let stream = createReadStream("examples/data.txt");

let main = () => {
  match(stream) {
    Ok(s) => {
      s.on("data", (chunk) => {
        match(chunk.length) {
          Ok(n) => { console.log("bytes", n) },
          Err(_) => { console.error("missing length") },
        };
      });
    },
    Err(_) => {
      console.error("could not open stream")
    },
  }
};
```

## Local JavaScript Files

Local JS modules use the same `js.module(...)` form. Relative specifiers are resolved from the `.wm`
source file, and generated code imports them by absolute `file://` URL so `wm run` can execute from
its temporary output directory:

```wm
from js.module("./helpers.js") import { shout };

let main = () => {
  match(shout("hello")) {
    Ok(text) => { print(text) },
    Err(_) => { print("failed") },
  }
};
```

If reflection cannot discover the type, import it `unsafe` with a manual type. The call is then
direct, without a `Result`:

```wm
from js.module("./helpers.js") import unsafe {
  shout: String -> String
};
```

For generated TypeScript modules with many exports, namespace imports expose reflected top-level
functions and nested object methods:

```wm
from js.module("./raylib_bindings.ts") import * as Raylib;
let _ = Raylib.loadRaylib("./raylib.dll");
let _ = Raylib.H.InitWindow(960, 540, "demo");
```

Default imports such as JavaScript's `import raylib from "./raylib_bindings.ts"` do not have a
dedicated Workman import form yet.

## JS Objects and Arrays

Use `JSON{}` for JS object literals:

```wm
let opts = JSON{
  method: "POST",
  headers: JSON{ "Content-Type": "application/json" },
  body: "hello"
};
```

Use `JSON[]` for JS array literals:

```wm
let args = JSON["-s", "https://example.com"];
```

These are the current practical way to pass plain JS object/array data into JS APIs. When a dynamic
boundary has been asserted to an expected shape, `Js.Array<T>` can carry element metadata for
JavaScript arrays while remaining an opaque JS value:

```wm
record Commit = { id: String, message: String };
record PushPayload = { commits: Js.Array<Commit> };

let payload: Result<PushPayload, Js.Error> = JSON.parse(bodyText)
  :> Result.andThen((raw) => { raw :> Json.assert });
```

Annotations on dynamic receiver results, such as a mapped `Js.Array<String>`, are intentionally not
casts. They currently require a real assertion or a more precise reflected receiver path.

Example:

```wm
from js.module("node:child_process") import { spawn };

let proc = spawn("curl", JSON["-s", "https://example.com"], JSON{
  stdio: JSON["ignore", "pipe", "inherit"],
  env: JSON{ "USER_AGENT": "Workman-FFI" },
});
```

## Dictionaries Become `Js.Dict`

A value read from JS whose TypeScript type is a pure string-keyed dictionary
(`Record<string, Layer>`, `{ [key: string]: number }`) reflects as `Js.Dict<T>`, read with the
`dict` host module:

```wm
from js.host("dict") import * as Dict;

let convos = tile.layers :> Result.map((layers) => Dict.get(layers, "convos"));
-- Result<Option<VectorTileLayer>, Js.Error>; members of the layer resolve as usual
```

A dictionary of mixed values, such as `Record<string, number | string | boolean>`, reads as
`Js.Dict<Js.Value>`; assert each value to the type you expect:

```wm
let number = (value: Js.Value) => {
  let n: Result<Real64, Js.Error> = value :> Json.assert;
  n
};
let topic = Dict.get(properties, "topic") :> Option.map(number);   -- Option<Result<Real64, Js.Error>>
```

`Json.assert` is currently an unchecked claim: its `Result` rejects only `null` and `undefined`,
not a value of another type.
Dictionaries whose values are not representable at all stay unresolved. Dictionary parameters keep
accepting `JSON{...}` object literals.

Bare package imports such as `js.module("@mapbox/vector-tile")` resolve from the project's
`node_modules` as TypeScript resolves them, including the packages their declarations import. An
explicit `deno.json` import-map entry still takes precedence.

## Nullish Values Become `Option`

Reflected JS APIs that can return `null` or `undefined` map to `Option<T>`.

Example:

```wm
from js.global("document") import { querySelector };

let found = querySelector("main");

let exists = match(found) {
  Ok(Some(_)) => { true },
  Ok(None) => { false },
  Err(_) => { false },
};
```

## Properties and Methods

Known JS objects support reflected property and method access:

```wm
from js.global import type { Request };

let read = (req: Request) => {
  let method = req.method;
  let signature = req.headers.get("x-hub-signature-256");
  (method, signature)
};
```

If the receiver is only known as `Js.Object`, property and method access uses dynamic JS lookup:

```wm
let readContent = (body: Js.Object) => {
  body.content
};
```

Dynamic lookup is fallible and returns `Result`.

Dotted access works on names: `response.ok`, `response.json()`. For a member of a computed
expression, pipe into the member: `"hello" :> .length`, `makeResponse() :> .ok`. Both forms use
the same safe FFI inference.

## Callbacks

JS callbacks are written as ordinary Workman lambdas:

```wm
stream.on("data", (chunk) => {
  print(chunk)
});
```

When TypeScript gives callback parameter types, wm uses those types for property and method
reflection inside the callback.

Workman functions are still unary in the ML sense. A callback that looks like multiple parameters is
a tuple-shaped Workman argument at the core boundary:

```wm
let hexByte = (byte: Real64, index, array) => {
  byte :> .toString(16)
};
```

For statically known named imports, including generated receiver bindings, a call
with literal tuple arguments can use a fixed-argument JavaScript entry point
without constructing that WM tuple. Conversions, receiver binding and safe
`Result`/`Task` error handling are preserved. First-class functions and calls with
existing tuple values retain the ordinary WM calling convention.

## Optional Arguments

Supplied optional JS parameters can usually be passed directly.

Example:

```wm
let fixed = value :> .toFixed(0);
```

If reflection exposes an optional value as `Option<T>` in a specific API, use `Some(value)` or
`None` for that API. Prefer the plain supplied form when it typechecks.

When a binding takes a nullable native pointer (for example a C string where `null` selects a
default), reflection may expose it opaquely instead of as `Option`. Assert the contract at the
import site with `as`, then pass `None` (which arrives as `null`) or `Some(value)`:

```wm
from js.module("raylib") import unsafe {
  loadShader as load: (Option<String>, Option<String>) -> Js.Value
};
```

## Common Patterns

Panic on JS errors in a small script:

```wm
let try = (result) => {
  match(result) {
    Ok(value) => { value },
    Err(_) => { Panic("JS FFI call failed") },
  }
};
```

Use it sparingly:

```wm
let text = try(Deno.readTextFile("README.md"));
```

Read a JS property with a fallback:

```wm
let content = match(body.content) {
  Ok(value) => { value },
  Err(_) => { "" },
};
```

## Current Limitations

- Some root globals still need manual types.
- Some Promise-heavy APIs still need a more precise reflected/manual boundary or an explicit
  `Json.assert`; ordinary annotations are not a workaround.
- Optional arguments may still require `Some(value)` for APIs where reflection exposes an
  `Option<T>` parameter.
- `JSON{}` and `JSON[]` are currently the clearest way to pass object/array-shaped JS data.
- `Js.Array<T>` currently supports only a small reflected dynamic receiver surface, such as `.map`,
  `.filter`, `.reduce`, `.join`, `.includes`, `.at`, and `.length`.
- Workman records and tuples are not yet automatically adapted to JS object/tuple-like shapes.
- Unsafe imports do not make every derived receiver call unsafe.
- Dynamic JS property access is useful, but less precise than reflected foreign types.

The intended direction is that ordinary Workman code should stay ML-shaped, while the FFI boundary
does the JavaScript-specific adaptation.
