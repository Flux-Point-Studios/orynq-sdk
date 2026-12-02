// Caller input is read once, at the boundary: a getter or Proxy cannot show one value to a check and another to a digest.

/**
 * A frozen plain copy of `source` with every key of `keys`, any of `optional` and no other own key, else `refusal`: one
 * spread reads each own property once, and the caller uses only the copy from then on.
 */
export function snapshotRecord(source: unknown, keys: readonly string[], refusal: string, optional: readonly string[] = []): Readonly<Record<string, unknown>> {
  if (typeof source !== "object" || source === null || Array.isArray(source)) throw new TypeError(refusal);
  const copy: Record<string, unknown> = { ...source };
  const own = Reflect.ownKeys(copy);
  if (keys.some(key => !Object.hasOwn(copy, key)) || own.some(key => typeof key !== "string" || !(keys.includes(key) || optional.includes(key)))) {
    throw new TypeError(refusal);
  }
  return Object.freeze(copy);
}

/** A frozen copy of an array's elements, reading its length once and each index once; longer than `max` is refused. */
export function snapshotList(source: unknown, refusal: string, max = Number.MAX_SAFE_INTEGER): readonly unknown[] {
  if (!Array.isArray(source)) throw new TypeError(refusal);
  const length: unknown = source.length;
  if (typeof length !== "number" || !Number.isSafeInteger(length) || length < 0 || length > max) throw new TypeError(refusal);
  const copy: unknown[] = [];
  for (let index = 0; index < length; index += 1) copy.push(source[index]);
  return Object.freeze(copy);
}

// The typed array intrinsics, which read a source's internal slots and consult none of its properties: no species, no
// constructor, no Proxy trap.
const TYPED_ARRAY = Object.getPrototypeOf(Uint8Array.prototype) as object;
const typedArrayName = Object.getOwnPropertyDescriptor(TYPED_ARRAY, Symbol.toStringTag)!.get!;
const typedArrayLength = Object.getOwnPropertyDescriptor(TYPED_ARRAY, "length")!.get!;
const typedArraySet = Uint8Array.prototype.set;

/** A fresh Uint8Array holding a byte string's bytes; anything but a real Uint8Array (a Buffer is one) is refused. */
export function snapshotBytes(source: unknown, refusal: string): Uint8Array {
  if (Reflect.apply(typedArrayName, source, []) !== "Uint8Array") throw new TypeError(refusal);
  const copy = new Uint8Array(Reflect.apply(typedArrayLength, source, []) as number);
  Reflect.apply(typedArraySet, copy, [source]);
  return copy;
}
