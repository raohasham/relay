import { NonRetryableError } from "./types.js";

// PostgreSQL jsonb rejects NUL and unpaired UTF-16 surrogates.
export function badText(text: string): boolean {
  return text.includes("\0") || /[\ud800-\udfff]/u.test(text);
}

export function jsonValue(
  value: unknown,
  label = "Step and workflow outputs",
): unknown {
  if (value === undefined) return null;
  try {
    const data = JSON.stringify(value, function (key, v) {
      const original = this[key];
      if (
        original &&
        typeof original === "object" &&
        !Array.isArray(original) &&
        Object.getPrototypeOf(original) !== Object.prototype &&
        Object.getPrototypeOf(original) !== null
      )
        throw new Error();
      if (badText(key) || (typeof v === "string" && badText(v)))
        throw new Error();
      if (
        typeof original === "object" &&
        original &&
        (typeof original.toJSON === "function" ||
          Object.getOwnPropertySymbols(original).length)
      )
        throw new Error();
      if (
        (typeof v === "number" && !Number.isFinite(v)) ||
        ["undefined", "symbol", "function"].includes(typeof v)
      )
        throw new Error();
      return v;
    });
    if (Buffer.byteLength(data) > 262144) throw new Error();

    return JSON.parse(data);
  } catch {
    throw new NonRetryableError(label + " must be JSON up to 256 KiB");
  }
}
