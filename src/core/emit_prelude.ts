import { basisCtorFieldCount, emitCtorBinding } from "./ctor_layout.ts";
import { basisCtorId, basisCtorJsName, basisTypes } from "../basis.ts";
import {
  BASIS_OPERATORS,
  BASIS_UNARY_OPERATORS,
  type BasisOperatorDescriptor,
} from "../basis_manifest.ts";

export function emitRuntimePrelude(): string[] {
  return [
    '"use strict";',
    // The tag marks Js.Array, not tuples. Tagging every tuple forced V8 to
    // allocate a properties backing store alongside each one, which measured as
    // ~9% of parse time; Js.Array values are far rarer and only cross the FFI
    // boundary. A missing-symbol load is nearly free because V8 caches the
    // negative lookup on the array's map, so the check stays cheap.
    "const __wm_js_array_tag = Symbol.for('wm.jsArray');",
    // Shared with std/js/byte_vector.js, which creates vectors and slices.
    "const __wm_word8_vector_data = Symbol.for('wm.Word8Vector.data');",
    "const __wm_word8_vector_slice_data = Symbol.for('wm.Word8VectorSlice.data');",
    // Shared with std/js/vector.js, which creates vectors and slices.
    "const __wm_vector_data = Symbol.for('wm.Vector.data');",
    "const __wm_vector_slice_data = Symbol.for('wm.VectorSlice.data');",
    "const __wm_is_tuple = (value) => globalThis.Array.isArray(value) && value[__wm_js_array_tag] !== true;",
    `const __wm_js_array_mark = (value) => {
  if (globalThis.Array.isArray(value) && value[__wm_js_array_tag] !== true) {
    // Defined rather than assigned so the mark is non-enumerable and stays
    // invisible to structural comparison of arrays handed back to JavaScript.
    // A foreign array may be frozen or sealed; an unmarked one is only ever
    // mistaken for a tuple, so failing to mark is not worth throwing over.
    try {
      globalThis.Object.defineProperty(value, __wm_js_array_tag, { value: true });
    } catch {
      // ignore
    }
  }
  return value;
};`,
    `const __wm_js_global = (path) => path.split(".").reduce((value, key) => value?.[key], globalThis);`,
    `const __wm_js_should_bind = (value) =>
  typeof value === "function" && !/^class\\s/.test(Function.prototype.toString.call(value));`,
    `const __wm_js_member = (path) => {
  const parts = path.split(".");
  const key = parts.pop();
  const owner = parts.length === 0 ? globalThis : __wm_js_global(parts.join("."));
  const value = owner?.[key];
  return __wm_js_should_bind(value) ? value.bind(owner) : __wm_js_array_mark(value);
};`,
    `const __wm_js_member_obj = (owner, key) => {
  const value = owner?.[key];
  return globalThis.Array.isArray(value) ? __wm_js_array_mark(value) : value;
};`,
    `const __wm_js_receiver_member = (path) => {
  if (path.length === 0) return (receiver, ...args) => receiver(...args);
  // The path is fixed when the binding is created, so resolve it once here
  // instead of slicing and reducing on every call.
  const key = path[path.length - 1];
  if (path.length === 1) {
    return (receiver, ...args) => {
      const value = receiver?.[key];
      if (typeof value === "function") return value.apply(receiver, args);
      return globalThis.Array.isArray(value) ? __wm_js_array_mark(value) : value;
    };
  }
  const ownerPath = path.slice(0, -1);
  return (receiver, ...args) => {
    let owner = receiver;
    for (let index = 0; index < ownerPath.length; index++) owner = owner?.[ownerPath[index]];
    const value = owner?.[key];
    if (typeof value === "function") return value.apply(owner, args);
    return globalThis.Array.isArray(value) ? __wm_js_array_mark(value) : value;
  };
};`,
    `const __wm_js_construct = (path) => (...args) => new (__wm_js_global(path))(...args);`,
    `const __wm_js_call = (fn, arg) => __wm_is_tuple(arg) ? fn(...arg) : fn(arg);`,
    `const __wm_js_option_wrap = (value) => value == null ? __wm_basis_None : __wm_basis_Some(value);`,
    `const __wm_js_option_unwrap = (value) => value?.ctor === -1 ? null : value?.ctor === -2 ? value.a0 : value;`,
    `const __wm_c_text_encoder = new globalThis.TextEncoder();
const __wm_c_string_to_cstr = (value) => {
  const bytes = __wm_c_text_encoder.encode(globalThis.String(value) + "\\0");
  return globalThis.Deno.UnsafePointer.of(bytes);
};
const __wm_c_codecs = {};
const __wm_c_initialize = (plan, args, bt) => {
  if (args.length === 1 && globalThis.Array.isArray(args[0]) && plan.writes.length > 1) args = args[0];
  const buffer = new ArrayBuffer(plan.size);
  const view = new DataView(buffer);
  plan.writes.forEach((write, index) => {
    if (write.copySize !== undefined) {
      new globalThis.Deno.UnsafePointerView(args[index].pointer).copyInto(new Uint8Array(buffer, write.offset, write.copySize));
    } else {
      bt[write.codec].write(args[index], view, { byteOffset: write.offset });
    }
  });
  return { pointer: globalThis.Deno.UnsafePointer.of(buffer), size: plan.size };
};
const __wm_c_setup_codec = async (descriptor, bt) => {
  const fields = {};
  for (const field of descriptor.fields) fields[field.name] = bt[field.codec];
  const codec = descriptor.fieldsOnly ? null : bt.createSizedStruct(fields);
  __wm_c_codecs[descriptor.name] = {
    codec,
    fields: Object.fromEntries(descriptor.fields.map(field => [field.name, { codec: bt[field.codec], offset: field.offset }])),
    size: descriptor.size,
    fieldNames: descriptor.fields.map((field) => field.name),
  };
};
const __wm_c_struct_new = (name, args) => {
  const entry = __wm_c_codecs[name];
  if (args.length === 1 && globalThis.Array.isArray(args[0]) && entry.fieldNames.length > 1) {
    args = args[0];
  }
  const value = {};
  entry.fieldNames.forEach((field, index) => { value[field] = args[index]; });
  const buffer = new ArrayBuffer(entry.size);
  entry.codec.write(value, new DataView(buffer));
  return globalThis.Deno.UnsafePointer.of(buffer);
};
const __wm_c_struct_get = (name, pointer, field) => {
  const entry = __wm_c_codecs[name];
  const view = new globalThis.Deno.UnsafePointerView(pointer);
  const dataView = new DataView(view.getArrayBuffer(entry.size));
  const member = entry.fields[field];
  return member.codec.read(dataView, { byteOffset: member.offset });
};
const __wm_c_struct_set = (name, args, field) => {
  if (args.length === 1 && globalThis.Array.isArray(args[0])) args = args[0];
  const [pointer, value] = args;
  const entry = __wm_c_codecs[name];
  const view = new DataView(new globalThis.Deno.UnsafePointerView(pointer).getArrayBuffer(entry.size));
  const member = entry.fields[field];
  member.codec.write(value, view, { byteOffset: member.offset });
};
const __wm_c_call = (symbol, args, converters, resultConverter) => {
  if (args.length === 1 && globalThis.Array.isArray(args[0]) && converters.length > 1) {
    args = args[0];
  }
  const converted = args.map((arg, index) => {
    const converter = converters[index];
    switch (converter) {
      case "string-to-cstr": return __wm_c_string_to_cstr(arg);
      case "option-string-to-cstr": {
        const unwrapped = __wm_js_option_unwrap(arg);
        return unwrapped === null ? null : __wm_c_string_to_cstr(unwrapped);
      }
      case "option-unwrap": return __wm_js_option_unwrap(arg);
      default: {
        if (typeof converter === "object" && converter.kind === "struct-by-value") {
          return __wm_c_struct_to_buffer(converter.name, arg);
        }
        return arg;
      }
    }
  });
  const result = symbol(...converted);
  switch (resultConverter) {
    case "cstr-to-string": {
      return new globalThis.Deno.UnsafePointerView(result).getCString();
    }
    case "option-cstr-to-string": {
      return result == null
        ? __wm_basis_None
        : __wm_basis_Some(new globalThis.Deno.UnsafePointerView(result).getCString());
    }
    case "option-wrap": return __wm_js_option_wrap(result);
    default: {
      if (typeof resultConverter === "object" && resultConverter.kind === "struct-read") {
        return __wm_c_codecs[resultConverter.name].codec.read(new DataView(result));
      }
      return result;
    }
  }
};
const __wm_c_struct_to_buffer = (name, value) => {
  const entry = __wm_c_codecs[name];
  const buffer = new ArrayBuffer(entry.size);
  entry.codec.write(value, new DataView(buffer));
  return buffer;
};`,
    `const __wm_js_to_workman = (value, converter) => {
  if (typeof converter === "object" && converter.kind === "dict") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, __wm_js_to_workman(item, converter.item)]));
  }
  if (converter === "option") return __wm_js_option_wrap(value);
  if (typeof converter === "object" && converter.kind === "optional") {
    return __wm_js_option_wrap(value == null ? value : __wm_js_to_workman(value, converter.item));
  }
  if (typeof converter === "object" && converter.kind === "task") {
    return Promise.resolve(value).then(
      (result) => __wm_basis_Ok(__wm_js_to_workman(result, converter.item)),
      (error) => __wm_basis_Err(__wm_js_error(error)),
    );
  }
  if (typeof converter === "object" && converter.kind === "tuple") {
    if (!globalThis.Array.isArray(value)) throw new TypeError("expected JavaScript tuple array");
    return converter.items.map((item, index) => __wm_js_to_workman(value[index], item));
  }
  if (typeof converter === "object" && converter.kind === "array") {
    if (!globalThis.Array.isArray(value)) throw new TypeError("expected JavaScript array");
    return __wm_js_array_mark(value.map((item) => __wm_js_to_workman(item, converter.item)));
  }
  if (typeof converter === "object" && converter.kind === "fn") {
    return (...args) => __wm_js_to_workman(
      value(...args.map((arg, index) => __wm_js_to_js(arg, converter.params[index] ?? "id"))),
      converter.result,
    );
  }
  // The "id" converter hands back a raw JavaScript value; an array arriving
  // this way has to be marked or it would read as a tuple. Guarded inline
  // because this runs on every FFI return, and almost none are arrays.
  return globalThis.Array.isArray(value) ? __wm_js_array_mark(value) : value;
};`,
    `const __wm_js_to_js = (value, converter) => {
  if (typeof converter === "object" && converter.kind === "dict") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, __wm_js_to_js(item, converter.item)]));
  }
  if (converter === "number") {
    if (typeof value === "number") return value;
    if (typeof value === "bigint") {
      const number = Number(value);
      if (Number.isFinite(number) && BigInt(number) === value) return number;
      throw new RangeError("PrecisionLoss: integer cannot be represented exactly as a JavaScript number");
    }
    throw new TypeError("expected a numeric JavaScript argument");
  }
  if (converter === "option") return __wm_js_option_unwrap(value);
  if (typeof converter === "object" && converter.kind === "optional") {
    const item = __wm_js_option_unwrap(value);
    return item == null ? item : __wm_js_to_js(item, converter.item);
  }
  if (typeof converter === "object" && converter.kind === "task") {
    return Promise.resolve(value).then((result) => {
      if (result?.ctor === ${basisCtorId("Ok")}) return __wm_js_to_js(result.a0, converter.item);
      throw result?.a0;
    });
  }
  if (typeof converter === "object" && converter.kind === "tuple") {
    if (!__wm_is_tuple(value)) throw new TypeError("expected Workman tuple");
    return converter.items.map((item, index) => __wm_js_to_js(value[index], item));
  }
  if (typeof converter === "object" && converter.kind === "array") {
    if (!globalThis.Array.isArray(value)) throw new TypeError("expected Workman Js.Array");
    return value.map((item) => __wm_js_to_js(item, converter.item));
  }
  if (typeof converter === "object" && converter.kind === "fn") {
    const callback = (...args) => {
      const converted = args.map((arg, index) => __wm_js_to_workman(arg, converter.params[index] ?? "id"));
      const expected = converter.params.length;
      const limited = converted.slice(0, expected);
      const workmanArg = limited.length === 0 ? undefined : limited.length === 1 ? limited[0] : limited;
      return __wm_js_to_js(
        value(workmanArg),
        converter.result,
      );
    };
    // Hosts such as Deno.serve inspect callback arity before deciding which arguments to pass.
    Object.defineProperty(callback, "length", { value: converter.params.length });
    return callback;
  }
  return value;
};`,
    `const __wm_js_apply = (fn, arg, converters, resultConverter, fallible) => {
  const invoke = () => {
  // Convert in place; the extra map allocated a second array on every call.
  const arity = converters.length;
  let args;
  if (arity === 0) {
    args = [];
  } else if (arity === 1) {
    args = [__wm_js_to_js(arg, converters[0] ?? "id")];
  } else {
    args = __wm_is_tuple(arg) ? Array.from(arg) : [arg];
    for (let index = 0; index < args.length; index++) {
      args[index] = __wm_js_to_js(args[index], converters[index] ?? "id");
    }
  }
  return fn(...args);
  };
  if (fallible === "task") {
    return __wm_js_task_from_thunk(invoke, resultConverter);
  }
  if (fallible === "result") {
    try {
      return __wm_basis_Ok(__wm_js_to_workman(invoke(), resultConverter));
    } catch (error) {
      return __wm_basis_Err(__wm_js_error(error));
    }
  }
  return __wm_js_to_workman(invoke(), resultConverter);
};`,
    `const __wm_js_task_from_thunk = (thunk, resultConverter) => {
  try {
    return Promise.resolve(thunk()).then(
      (value) => __wm_basis_Ok(__wm_js_to_workman(value, resultConverter)),
      (error) => __wm_basis_Err(__wm_js_error(error)),
    );
  } catch (error) {
    return Promise.resolve(__wm_basis_Err(__wm_js_error(error)));
  }
};`,
    `const __wm_eq = (left, right) => {
  if (left === right) return true;
  if (left === null || right === null || typeof left !== "object" || typeof right !== "object") return false;
  // Pairs still to compare, in an explicit stack: a list is nested cons cells,
  // so recursion would use one JS frame per element and overflow on long lists.
  const pending = [left, right];
  const push = (aItems, bItems) => {
    for (let index = aItems.length - 1; index >= 0; index--) pending.push(aItems[index], bItems[index]);
  };
  while (pending.length > 0) {
    const b = pending.pop();
    const a = pending.pop();
    if (a === b) continue;
    // Unequal primitive values cannot be structural containers. Reject them
    // before probing vector symbols on primitive strings/numbers in hot comparisons.
    if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
    const aBytes = a?.[__wm_word8_vector_data];
    const bBytes = b?.[__wm_word8_vector_data];
    if (aBytes !== undefined || bBytes !== undefined) {
      if (!(aBytes !== undefined && bBytes !== undefined && aBytes.length === bBytes.length &&
        aBytes.every((item, index) => item === bBytes[index]))) return false;
      continue;
    }
    const aItems = a?.[__wm_vector_data];
    const bItems = b?.[__wm_vector_data];
    if (aItems !== undefined || bItems !== undefined) {
      if (!(aItems !== undefined && bItems !== undefined && aItems.length === bItems.length)) return false;
      push(aItems, bItems);
      continue;
    }
    if (a?.[__wm_word8_vector_slice_data] !== undefined || b?.[__wm_word8_vector_slice_data] !== undefined) {
      return false;
    }
    if (globalThis.Array.isArray(a) || globalThis.Array.isArray(b)) {
      if (!(globalThis.Array.isArray(a) && globalThis.Array.isArray(b) && a.length === b.length)) return false;
      push(a, b);
      continue;
    }
    if ("ctor" in a || "ctor" in b) {
      if (a.ctor !== b.ctor) return false;
      // Same constructor, same fields: a0, a1, ... as the layout in core/ctor_layout.ts.
      for (let index = 0; ("a" + index) in a; index++) pending.push(a["a" + index], b["a" + index]);
      continue;
    }
    const ak = Object.keys(a).sort();
    const bk = Object.keys(b).sort();
    if (!(ak.length === bk.length && ak.every((key, index) => key === bk[index]))) return false;
    push(ak.map((key) => a[key]), bk.map((key) => b[key]));
  }
  return true;
};`,
    `const __wm_show = (value, seen = new WeakSet(), quoteStrings = false) => {
  if (value === undefined) return "void";
  if (value === null) return "null";
  if (typeof value === "string") return quoteStrings ? JSON.stringify(value) : value;
  if (typeof value === "number" || typeof value === "boolean") return globalThis.String(value);
  if (typeof value === "bigint") return globalThis.String(value);
  if (typeof value === "function") return "<function>";
  if (typeof value !== "object") return globalThis.String(value);
  if (seen.has(value)) return "<cycle>";
  seen.add(value);
  let shown;
  if (value[__wm_word8_vector_data] !== undefined) {
    shown = "Word8Vector[" + globalThis.Array.from(value[__wm_word8_vector_data]).join(", ") + "]";
  } else if (value[__wm_word8_vector_slice_data] !== undefined) {
    const slice = value[__wm_word8_vector_slice_data];
    shown = "Word8VectorSlice[" + globalThis.Array.from(
      __wm_word8_vector_bytes(slice.vector).subarray(slice.offset, slice.offset + slice.length),
    ).join(", ") + "]";
  } else if (value[__wm_vector_data] !== undefined) {
    shown = "Vector[" + value[__wm_vector_data]
      .map((item) => __wm_show(item, seen, quoteStrings)).join(", ") + "]";
  } else if (value[__wm_vector_slice_data] !== undefined) {
    const slice = value[__wm_vector_slice_data];
    shown = "VectorSlice[" + slice.vector[__wm_vector_data]
      .slice(slice.offset, slice.offset + slice.length)
      .map((item) => __wm_show(item, seen, quoteStrings)).join(", ") + "]";
  } else if (__wm_is_tuple(value)) {
    shown = "(" + value.map((item) => __wm_show(item, seen, quoteStrings)).join(", ") + ")";
  } else if (value.ctor === ${basisCtorId("Cons")} || value.ctor === ${basisCtorId("Nil")}) {
    const items = [];
    const spine = new WeakSet();
    let cursor = value;
    while (cursor?.ctor === ${basisCtorId("Cons")}) {
      if (spine.has(cursor)) { items.push("<cycle>"); break; }
      spine.add(cursor);
      items.push(__wm_show(cursor.a0, seen, quoteStrings));
      cursor = cursor.a1;
    }
    shown = "[" + items.join(", ") + "]";
  } else if ("ctor" in value) {
    if (!("a0" in value)) {
      shown = value.name;
    } else {
      const payload = __wm_ctor_payload(value);
      shown = value.name + "(" + (__wm_is_tuple(payload) ? payload : [payload])
        .map((part) => __wm_show(part, seen, quoteStrings)).join(", ") + ")";
    }
  } else if (globalThis.Array.isArray(value)) {
    shown = "[" + value.map((item) => __wm_show(item, seen, quoteStrings)).join(", ") + "]";
  } else {
    shown = "{ " + Object.keys(value).sort().map((key) => key + " = " + __wm_show(value[key], seen, quoteStrings)).join(", ") + " }";
  }
  seen.delete(value);
  return shown;
};`,
    "const print = (value) => console.log(__wm_show(value));",
    "const __wm_repl_show = (value) => __wm_show(value, new WeakSet(), true);",
    `const __wm_text_of = (value) => {
  try {
    return __wm_show(value);
  } catch (_error) {
    return "?";
  }
};`,
    "const __wm_fail = (name, message) => { const e = new Error(message); e.name = name; throw e; };",
    ...emitBasisConstructors(),
    `const __wm_js_error = (error) => {
  try {
    if (error instanceof Error) return __wm_basis_Js_Error(globalThis.String(error.message));
    if (typeof error === "string") return __wm_basis_Js_Error(error);
    if (error && typeof error === "object" && "message" in error) {
      return __wm_basis_Js_Error(globalThis.String(error.message));
    }
  } catch (_error) {
    return __wm_basis_Js_Unknown;
  }
  return __wm_basis_Js_Unknown;
};`,
    // Int32 values are JS integers kept in range. A sum or difference is exact, and a rounded
    // product cannot land back in range, so one check after the operation detects overflow.
    // `| 0` also turns the -0 from `0 * -1` into 0.
    `const __wm_i32_check = (value) => value >= -2147483648 && value <= 2147483647
  ? value | 0
  : __wm_fail("Panic", "Int32 overflow");`,
    "const __wm_i32_add = ([a, b]) => __wm_i32_check(a + b);",
    "const __wm_i32_sub = ([a, b]) => __wm_i32_check(a - b);",
    "const __wm_i32_mul = ([a, b]) => __wm_i32_check(a * b);",
    "const __wm_i32_neg = (a) => __wm_i32_check(-a);",
    // `%` truncates toward zero for every numeric type, as JS does; `| 0` turns `-1 % 1`'s -0
    // into 0. Integer `%` by zero fails like `Int32.mod`, never yielding NaN or a RangeError.
    `const __wm_i32_rem = ([a, b]) => b === 0
  ? __wm_fail("Panic", "Int32 division by zero")
  : (a % b) | 0;`,
    // Int64 values are BigInts kept in range, as std/js/int64.js keeps them.
    `const __wm_i64_check = (value) => value >= -(1n << 63n) && value < (1n << 63n)
  ? value
  : __wm_fail("Panic", "Int64 overflow");`,
    "const __wm_i64_add = ([a, b]) => __wm_i64_check(a + b);",
    "const __wm_i64_sub = ([a, b]) => __wm_i64_check(a - b);",
    "const __wm_i64_mul = ([a, b]) => __wm_i64_check(a * b);",
    "const __wm_i64_neg = (a) => __wm_i64_check(-a);",
    `const __wm_i64_rem = ([a, b]) => b === 0n
  ? __wm_fail("Panic", "Int64 division by zero")
  : a % b;`,
    `const __wm_i64_div = ([a, b]) => {
  if (b === 0n) return __wm_fail("Panic", "Int64 division by zero");
  const q = a / b, r = a % b;
  return __wm_i64_check(r !== 0n && (r < 0n) !== (b < 0n) ? q - 1n : q);
};`,
    `const __wm_i64_mod = ([a, b]) => {
  if (b === 0n) return __wm_fail("Panic", "Int64 division by zero");
  const r = a % b;
  return r !== 0n && (r < 0n) !== (b < 0n) ? r + b : r;
};`,
    // Word arithmetic wraps, as std/js/word.js does: 8- to 32-bit words are numbers, Word64 a BigInt.
    ...[8, 16, 32].flatMap((bits) => {
      const wrap = bits === 32 ? "(value) >>> 0" : `(value) & ${(1 << bits) - 1}`;
      const multiply = bits === 32 ? "Math.imul(a, b) >>> 0" : `__wm_w${bits}_wrap(a * b)`;
      return [
        `const __wm_w${bits}_wrap = (value) => ${wrap};`,
        `const __wm_w${bits}_add = ([a, b]) => __wm_w${bits}_wrap(a + b);`,
        `const __wm_w${bits}_sub = ([a, b]) => __wm_w${bits}_wrap(a - b);`,
        `const __wm_w${bits}_mul = ([a, b]) => ${multiply};`,
        `const __wm_w${bits}_rem = ([a, b]) => b === 0
  ? __wm_fail("Panic", "Word${bits} division by zero")
  : a % b;`,
        `const __wm_w${bits}_div = ([a, b]) => b === 0
  ? __wm_fail("Panic", "Word${bits} division by zero") : Math.floor(a / b);`,
        `const __wm_w${bits}_mod = __wm_w${bits}_rem;`,
      ];
    }),
    "const __wm_w64_add = ([a, b]) => BigInt.asUintN(64, a + b);",
    "const __wm_w64_sub = ([a, b]) => BigInt.asUintN(64, a - b);",
    "const __wm_w64_mul = ([a, b]) => BigInt.asUintN(64, a * b);",
    `const __wm_w64_rem = ([a, b]) => b === 0n
  ? __wm_fail("Panic", "Word64 division by zero")
  : a % b;`,
    `const __wm_w64_div = ([a, b]) => b === 0n
  ? __wm_fail("Panic", "Word64 division by zero") : a / b;`,
    "const __wm_w64_mod = __wm_w64_rem;",
    // Real32 values are numbers rounded to single precision after each operation.
    "const __wm_f32_add = ([a, b]) => Math.fround(a + b);",
    "const __wm_f32_sub = ([a, b]) => Math.fround(a - b);",
    "const __wm_f32_mul = ([a, b]) => Math.fround(a * b);",
    "const __wm_f32_div = ([a, b]) => Math.fround(a / b);",
    "const __wm_f32_rem = ([a, b]) => Math.fround(a % b);",
    "const __wm_f32_neg = (a) => Math.fround(-a);",
    // The rest of `Int32` (checked arithmetic, conversions, bounds, `toString`) is the SubsetML
    // Basis's SubsetInt32, which std/int32.wm re-exports.
    `const __wm_basis_Int32 = {
  // SML semantics: div rounds toward negative infinity and a nonzero mod has the divisor's sign.
  div: ([a, b]) => b === 0
    ? __wm_fail("Panic", "Int32 division by zero")
    : __wm_i32_check(Math.floor(a / b)),
  mod: ([a, b]) => {
    if (b === 0) return __wm_fail("Panic", "Int32 division by zero");
    const r = a % b;
    return (r !== 0 && (r < 0) !== (b < 0) ? r + b : r) | 0;
  },
};`,
    "const __wm_i32_div = __wm_basis_Int32.div;",
    "const __wm_i32_mod = __wm_basis_Int32.mod;",
    // Keep the host assertion runtime separate from the source std Json namespace.
    `const __wm_basis_Json = {
  assert: (value) => value == null
    ? __wm_basis_Err(__wm_js_error(new Error("Json.assert failed")))
    : __wm_basis_Ok(value),
};`,
    `const __wm_array_to_list = (items, tail = __wm_basis_Nil) => {
  let list = tail;
  for (let index = items.length - 1; index >= 0; index--) {
    list = { ctor: ${basisCtorId("Cons")}, name: "Cons", a0: items[index], a1: list };
  }
  return list;
};`,
    `const __wm_list_to_array = (list) => {
  const items = [];
  let cursor = list;
  while (cursor?.ctor === ${basisCtorId("Cons")}) {
    items.push(cursor.a0);
    cursor = cursor.a1;
  }
  return __wm_js_array_mark(items);
};`,
    `const __wm_word8_vector_bytes = (vector) => {
  const bytes = vector?.[__wm_word8_vector_data];
  if (!(bytes instanceof globalThis.Uint8Array)) {
    return __wm_fail("TypeError", "expected Word8Vector.Vector");
  }
  return bytes;
};`,
    `const Js = {
  Array: {
    toList: __wm_array_to_list,
    fromList: __wm_list_to_array,
  },
};`,
    `const __wm_basis_Text = {
  of: __wm_text_of,
};`,
    `const __wm_basis_Option = {
  None: __wm_basis_None,
  Some: __wm_basis_Some,
};`,
    `const __wm_basis_List = {
  Nil: __wm_basis_Nil,
  Cons: __wm_basis_Cons,
};`,
    `const __wm_basis_Result = {
  Ok: __wm_basis_Ok,
  Err: __wm_basis_Err,
};`,
    `const __wm_error_message = (error) => {
  if (error && typeof error === "object" && "message" in error) return globalThis.String(error.message);
  return globalThis.String(error);
};`,
    ...emitBasisOperators(),
  ];
}

/**
 * Implementations of the fixed operator catalog, keyed by the manifest's spelling.
 *
 * `B303`/`G9`: the dynamic artifact is built from the same description as the static
 * one. The runtime *name* of each operator comes from `BASIS_OPERATORS`, so a manifest
 * change cannot leave the static basis advertising a runtime value nothing defines.
 * Only the JavaScript body lives here.
 */
const OPERATOR_BODIES: Readonly<Record<string, string>> = Object.freeze({
  "++": "([a, b]) => a + b",
  "+": "([a, b]) => a + b",
  "-": "(x) => __wm_is_tuple(x) ? x[0] - x[1] : -x",
  "*": "([a, b]) => a * b",
  "/": "([a, b]) => a / b",
  "div": "([a, b]) => typeof a === 'bigint' ? __wm_i64_div([a, b]) : __wm_i32_div([a, b])",
  "mod": "([a, b]) => typeof a === 'bigint' ? __wm_i64_mod([a, b]) : __wm_i32_mod([a, b])",
  "%": "([a, b]) => a % b",
  "==": "([a, b]) => __wm_eq(a, b)",
  "!=": "([a, b]) => !__wm_eq(a, b)",
  "<": "([a, b]) => a < b",
  "<=": "([a, b]) => a <= b",
  ">": "([a, b]) => a > b",
  ">=": "([a, b]) => a >= b",
  "&&": "([a, b]) => a && b",
  "||": "([a, b]) => a || b",
});

/**
 * Unary operator implementations, keyed by spelling like the binary bodies above.
 *
 * Unary minus has no entry: it shares the binary `-` descriptor, whose implementation
 * already distinguishes the tuple and scalar cases.
 */
const UNARY_OPERATOR_BODIES: Readonly<Record<string, string>> = Object.freeze({
  "!": "(x) => !x",
});

const DIRECT_OPERATOR_BODIES: Readonly<Record<string, string>> = Object.freeze({
  "&&": "(a, b) => a && b",
  "||": "(a, b) => a || b",
});

function emitBasisOperators(): string[] {
  return [
    ...definitionsFor(BASIS_OPERATORS, OPERATOR_BODIES, "BASIS_OPERATORS"),
    ...definitionsFor(BASIS_UNARY_OPERATORS, UNARY_OPERATOR_BODIES, "BASIS_UNARY_OPERATORS"),
    // Direct entry points let statically known operator applications avoid their argument tuple.
    ...directDefinitionsFor(BASIS_OPERATORS),
  ];
}

function directDefinitionsFor(operators: readonly BasisOperatorDescriptor[]): string[] {
  return operators.flatMap((operator) => {
    if (!operator.directRuntimeName) return [];
    const body = DIRECT_OPERATOR_BODIES[operator.spelling];
    if (!body) {
      throw new Error(
        `basis operator ${operator.spelling} has no direct runtime implementation`,
      );
    }
    return [`const ${operator.directRuntimeName} = ${body};`];
  });
}

function definitionsFor(
  operators: readonly BasisOperatorDescriptor[],
  bodies: Readonly<Record<string, string>>,
  catalog: string,
): string[] {
  return operators.map((operator) => {
    const body = bodies[operator.spelling];
    if (!body) {
      throw new Error(
        `basis operator ${operator.spelling} has no runtime implementation; ` +
          `every ${catalog} entry needs one so static and dynamic profiles correspond`,
      );
    }
    return `const ${operator.runtimeName} = ${body};`;
  });
}

function emitBasisConstructors(): string[] {
  return [
    // The payload of a constructor value as one value; see core/ctor_layout.ts.
    `const __wm_ctor_payload = (value) => {
  if (!("a1" in value)) return value.a0;
  const items = [value.a0, value.a1];
  for (let index = 2; ("a" + index) in value; index++) items.push(value["a" + index]);
  return items;
};`,
    ...basisTypes.flatMap((type) =>
      type.ctors.map((ctor) =>
        emitCtorBinding(
          basisCtorJsName(ctor.id)!,
          ctor.id,
          ctor.name,
          basisCtorFieldCount(ctor.args),
          // Nullary values match by identity; share them across separately compiled libraries
          // and @goodpuppies/workman/interop.
          `workman.basis.ctor.${ctor.id}`,
        )
      )
    ),
  ];
}
