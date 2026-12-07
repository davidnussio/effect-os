import { DateTime, Effect, Predicate, Schema } from "effect"
import type { CommandSchema } from "./command"

const scalar = (value: unknown): string =>
  value === null || value === undefined ? "-"
    : DateTime.isDateTime(value) ? DateTime.formatIso(value)
    : Predicate.isObject(value) ? JSON.stringify(value)
    : String(value)

const table = (rows: ReadonlyArray<{ readonly [key: string]: unknown }>) => {
  const columns = Object.keys(rows[0] ?? {})
  const cells = [columns, ...rows.map(row => columns.map(column => scalar(row[column])))]
  const widths = columns.map((_, index) => Math.max(...cells.map(line => line[index]!.length)))
  // The last column is not padded, so lines carry no trailing spaces.
  return cells.map(line => line.map((cell, index) => index === line.length - 1 ? cell : cell.padEnd(widths[index]!)).join("  "))
}

// DateTime values are objects too, but render as a single value.
const isRecord = (value: unknown): value is { readonly [key: string]: unknown } =>
  Predicate.isObject(value) && !DateTime.isDateTime(value)

/**
 * Renders a command result for the console. Strings print as they are,
 * records as `key: value` lines and arrays of records as a table.
 */
export const renderText = (value: unknown): string => {
  if (value === undefined) return ""
  if (Predicate.isString(value)) return value === "" || value.endsWith("\n") ? value : `${value}\n`
  if (Array.isArray(value)) {
    if (value.length === 0) return ""
    const lines = value.every(isRecord) ? table(value) : value.map(scalar)
    return lines.join("\n") + "\n"
  }
  if (isRecord(value)) {
    return Object.entries(value).map(([key, field]) => `${key}: ${scalar(field)}`).join("\n") + "\n"
  }
  return `${scalar(value)}\n`
}

/**
 * Encodes a result with the command's output schema into its canonical JSON
 * form, for example DateTime values as ISO strings. The schema, not the
 * value's runtime shape, decides the representation.
 */
export const renderJson = (schema: CommandSchema, value: unknown) =>
  Effect.map(
    Schema.encodeUnknownEffect(Schema.toCodecJson(schema))(value),
    json => `${JSON.stringify(json ?? null, null, 2)}\n`
  )
