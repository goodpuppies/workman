let calls = 0;
function number(value: number): number {
  if (typeof value !== "number") throw new TypeError("JS received a non-number");
  return value;
}
export function echo(value: number): number {
  calls++;
  return number(value);
}
export function count(): number {
  return calls;
}
export async function echoLater(value: number): Promise<number> {
  calls++;
  return number(value);
}
export function callback(fn: () => number): number {
  return number(fn());
}
export function array(values: number[]): number {
  return number(values[0]);
}
export function optional(value: number | null): number {
  return number(value ?? -1);
}
