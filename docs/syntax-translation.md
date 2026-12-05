# Translating SML syntax to Workman

`wm translate` uses the bundled SubsetML translator to turn an SML source file into
Workman syntax. Output goes to stdout by default:

```sh
wm translate --from sml example.sml
wm translate --from sml example.sml -o example.wm
cat example.sml | wm translate --from sml -
wm check example.wm
```

The reader accepts SubsetML syntax plus prefix `fun` declarations, including
curried arguments, multiple pattern clauses, result type annotations, nested
functions, and mutually recursive functions joined by `and`. It lowers `fun` to
recursive `fn` bindings before using SubsetML's existing WM printer. Generated
parameters avoid source identifiers, and pattern matching happens after all
curried arguments arrive.

For example, `fun add (x : int) (y : int) = x + y` becomes a curried WM function
called as `add(1)(2)`. `Int64.int` becomes `Int64.Int`, `SOME` becomes `Some`, and
`NONE` becomes `None`.

This command converts syntax; it does not port arbitrary SML Basis APIs or
validate a complete application. Unsupported forms such as exceptions, functors,
and infix function declarations still need manual changes. Run `wm check` on the
result and adapt library calls as needed. The ordinary SubsetML checker continues
to reject `fun`.

`-o` writes the destination only after translation succeeds. For compiling a WM
application and its imports to an MLton project, use `wm sml` instead.
