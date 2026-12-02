# Default pervasive values

The shared Basis ordering type `Order` and its constructors `Less`, `Equal`, and
`Greater` are available without imports. They retain the type and constructor
identities defined by `basis/order.wm`, including in patterns:

```wm
let rank: Order -> Real64 = match {
  Less => -1,
  Equal => 0,
  Greater => 1
};
let result = match(Real64.compare(1, 0)) {
  Ok(Greater) => true,
  _ => false
};
```

This follows the SML Basis Library's top-level `order` datatype, using WM names.
Comparison functions remain qualified or explicitly imported: `Real64.compare`, or
`Order.compareInt` and `Order.compareReal` through the implicit `Order` namespace. The ordering
type and constructors are omitted under `-- @no-prelude`, shadow normally, and are not
re-exported by user modules.

The carrier record types `Carrier` and `Applicative` from `std/monad.wm` are also in scope
without an import, so a module can register a carrier with a plain `.{ succeed, map, … }`
literal (see [carriers.md](carriers.md)).

These library functions are available without an import in ordinary Workman
modules. Calls keep the defining library's data-first argument order.

| Defining library | Unqualified functions |
| --- | --- |
| Shared Basis list (`basis/list.wm`) | `map`, `filter`, `forEach`, `foldLeft`, `foldRight`, `head`, `tail`, `length32`, `isEmpty`, `reverse`, `concat` |
| Shared Basis option (`basis/option.wm`) | `getOr`, `isSome`, `toResult` |
| Shared Basis bool (`basis/bool.wm`) | `not` |
| Shared Basis char (`basis/char.wm`) | `chr` (`fromCode`), `ord` (`toCode`) |
| Shared Basis string (`basis/string.wm`) | `explode` (`fromNative`), `implode` (`toNative`), `size32`, `str` |
| WM General | `before`, `ignore`, `o` |
| WM Real | `ceil`, `floor`, `round`, `trunc` |
| WM List (`std/list.wm`) | `length` (Int64) |
| WM String (`std/string.wm`) | `size` (Int64), `toList` (`String.toList`) |
| WM Vector | `vector` (the `Vector.fromList` function) |

The shared SubsetML Basis owns the portable list, option, boolean, character and string operations. The
remaining functions come from existing WM extensions. Each pervasive refers to
the original function value, with the same polymorphism, error types and runtime
identity; it is not a wrapper with another calling convention.

```wm
let doubled = map([1, 2, 3], (n) => { n * 2 });
let selected = filter(doubled, (n) => { n > 2 });
let flattened = concat([[1, 2], [], [3]]);
let count: Int32 = length(flattened);

// Both callbacks receive (element, accumulator).
let left = foldLeft([1, 2, 3], "", (item, acc) => { acc ++ Text.of(item) });
let right = foldRight([1, 2, 3], "", (item, acc) => { acc ++ Text.of(item) });
// left is "123"; right is "321".
```

When a two-parameter callback mixes up a record element and a numeric accumulator,
a failed comparison or arithmetic operation can include a “Possible parameter order issue”
hint. The checker uses the expected parameter types and record-field access to suggest a swap;
the hint also applies to user-defined callback APIs. It does not reorder parameters automatically.
It also checks callbacks whose bodies infer successfully but whose parameter types disagree with
the call, such as a string accumulator paired with an integer element. A swap is suggested only
when it makes the complete callback signature compatible, including the return type; ambiguous
swaps and swaps that leave other type conflicts receive no hint.

`concat` flattens one list level. String concatenation expressions use `++`;
joining a list of strings remains available through an explicit import of
`basis/string.wm`'s `concat`.

`head` and `tail` return `Result` with the shared list module's `Error` type;
empty input produces its `EmptyList` error. `getOr` takes an `Option` and an
eager fallback value. `forEach` requires a callback returning `Void`.

`toResult(option, error)` turns `Some(value)` into `Ok(value)` and `None` into
`Err(error)`. The caller chooses the error type and value. `not` is a first-class
`Bool -> Bool` function, so `map([true, false], not)` returns `[false, true]`.

The character and string functions use the shared Basis's **byte** domain (codes
0–255), with checked `Result` boundaries:

| Function | Type | Failure |
| --- | --- | --- |
| `chr` | `Int32 -> Result<Char, Chars.Error>` | `Chars.InvalidCode` outside 0–255 |
| `ord` | `Char -> Result<Int32, Chars.Error>` | `Chars.NonByteCharacter` for a foreign non-byte character |
| `explode` | `String -> Result<List<Char>, Strings.Error>` | `Strings.NonByte(offset)` at the first non-byte element |
| `implode` | `List<Char> -> Result<String, Strings.Error>` | `Strings.NonByte(offset)` at the first non-byte character |
| `size` | `String -> Result<Int32, Strings.Error>` | Same full byte validation as `explode` |
| `str` | `Char -> Result<String, Strings.Error>` | `Strings.NonByte(0)` for a non-byte character |

`Chars` and `Strings` denote explicit import aliases for `basis/char.wm` and
`basis/string.wm`; the implicit `Char` and `String` namespaces hold the same names. Empty strings, NULs
and high bytes round-trip exactly. `size` counts bytes after validation and takes
linear time. These functions do not encode or decode Unicode text.

```wm
let bytes = explode("abc"); // Ok(['a', 'b', 'c'])
let native = implode(['a', 'b', 'c']); // Ok("abc")
let count = size("abc"); // Ok(3: Int32)
let initial = str('a'); // Ok("a")
let code = ord('a'); // Ok(97: Int32)
let character = chr(97: Int32); // Ok('a')
```

`toList: String -> List<String>` is a WM std convenience, also available as
`String.toList`. It composes shared Basis byte extraction and single-character
string construction: `toList("abc")` is `["a", "b", "c"]`, and `toList("")` is
`[]`. NUL and high bytes are preserved. Any conversion error returns `[]` for the
whole input, including non-byte text such as an emoji or a character above 255.
Use `explode` when the caller needs the typed error. `std/string.wm` has no direct
JS FFI; all host access stays behind the shared Basis adapters.

The current rounding helpers return `Result<Real64, Basis.Error>`, report NaN as
`Err(Basis.Domain)`, and panic on infinity. `print` remains available separately
with its existing generic display and newline behavior.

The implicit `List` namespace extends the shared Basis. `List.length` and bare `length`
both return `Int64`; `List.length32` and bare `length32` return `Int32`, and `List.foldLeft` and bare `foldLeft` both pass `(element, accumulator)`
to their callbacks. Explicit imports retain the same operations; choose an alias when useful:

```wm
from "basis/list.wm" import * as Lists;
let count: Int32 = Lists.length32([1, 2]);
```

Local declarations, parameters and explicit imports shadow pervasive values under
the ordinary scope rules. Pervasives do not become exports of every module.
`-- @no-prelude` selects the kernel profile and omits these library projections;
its existing `print` binding remains available. Public Basis modules are available as implicit
namespaces such as `Char`, `OS` and `StringCvt`; only the selected pervasives are unqualified.
Host-adapter modules remain import-only. Explicit library imports also work under `-- @no-prelude`.
