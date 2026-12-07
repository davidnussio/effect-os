import { DateTime, Effect, Predicate, Schema } from "effect"
import type { CommandSchema } from "./command"
import { arrayOf, type Element, type Format, type Row } from "./pipeline"

const scalar = (value: unknown): string =>
  value === null || value === undefined ? "-"
    : DateTime.isDateTime(value) ? DateTime.formatIso(value)
    : Predicate.isObject(value) ? JSON.stringify(value)
    : String(value)

const table = (
  rows: ReadonlyArray<{ readonly [key: string]: unknown }>,
  columns = Object.keys(rows[0] ?? {}),
  rightAligned: ReadonlyArray<boolean> = []
) => {
  const cells = [columns, ...rows.map(row => columns.map(column => scalar(row[column])))]
  const widths = columns.map((_, index) => Math.max(...cells.map(line => line[index]!.length)))
  const pad = (cell: string, index: number) =>
    rightAligned[index] ? cell.padStart(widths[index]!)
      // The last column is not padded, so lines carry no trailing spaces.
      : index === columns.length - 1 ? cell
      : cell.padEnd(widths[index]!)
  return cells.map(line => line.map(pad).join("  "))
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

// RFC 4180: quote a field that contains a separator, a quote or a line break.
const csvField = (value: unknown) => {
  const text = value === null || value === undefined ? ""
    : Predicate.isString(value) ? value
    : Predicate.isObjectKeyword(value) ? JSON.stringify(value)
    : String(value)
  return /[",\r\n]/.test(text) ? `"${text.replaceAll("\"", "\"\"")}"` : text
}

/**
 * Renders the rows at the end of a pipeline. The columns come from the
 * element schema, so an empty result still has a header in CSV. JSON and
 * CSV use the schema's JSON encoding; table and text show the typed values.
 */
export const renderRows = Effect.fnUntraced(function* (format: Format, element: Element, rows: ReadonlyArray<Row>) {
  const columns = element.fields.map(field => field.name)
  switch (format) {
    case "json":
      return yield* renderJson(arrayOf(element), rows)
    case "csv": {
      const encoded = yield* Schema.encodeUnknownEffect(Schema.toCodecJson(arrayOf(element)))(rows)
      const records = Array.isArray(encoded) ? encoded.filter(isRecord) : []
      const lines = [columns, ...records.map(record => columns.map(column => record[column]))]
      // LF line ends, as on the console. Quoted fields may still contain CR.
      return lines.map(line => line.map(csvField).join(",")).join("\n") + "\n"
    }
    case "table":
      return rows.length === 0 ? "" : table(rows, columns, element.fields.map(field => field.kind._tag === "number")).join("\n") + "\n"
    case "text":
      return rows.map(row => columns.map(column => scalar(row[column])).join("\t") + "\n").join("")
  }
})
