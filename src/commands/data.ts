import { Effect, Option, Predicate, Schema } from "effect"
import * as Command from "../command"
import { FileSystemError, InputError } from "../errors"
import { elementOf, type Element, type Row } from "../pipeline"
import { cat } from "./files"

const jsonRecords = Schema.fromJsonString(Schema.Union([Schema.JsonObject, Schema.Array(Schema.JsonObject)]))
export const isRows = (value: unknown): value is ReadonlyArray<Row> =>
  Array.isArray(value) && value.every(Predicate.isObject)

export const parseJson = (text: string, command = "from-json") =>
  Schema.decodeUnknownEffect(jsonRecords)(text.replace(/^\uFEFF/, "")).pipe(
    Effect.map(value => isRows(value) ? value : [value]),
    Effect.mapError(error => new InputError({ command, message: `Expected a JSON object or an array of objects. ${error.message}` }))
  )

// Keep identifiers such as 001 and large integer keys intact.
const scalar = (text: string): Schema.Json => {
  if (text === "") return null
  if (text === "true" || text === "false") return text === "true"
  if (/^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/.test(text)) {
    const n = Number(text)
    if (Number.isFinite(n) && (!Number.isInteger(n) || Number.isSafeInteger(n))) return n
  }
  return text
}

// The renderer quotes commas, quotes and line breaks. Keep a quoted newline
// inside the cell and treat CRLF as a single separator between records.
export const parseCsv = (input: string) => Effect.gen(function* () {
  const text = input.replace(/^\uFEFF/, "")
  const rows: Array<Schema.JsonObject> = []
  let headers: Array<string> | undefined
  let cells: Array<string> = []
  let cell = ""
  let quoted = false
  let closed = false
  const invalid = (reason: string) =>
    new InputError({ command: "open", message: `CSV record ${headers ? rows.length + 2 : 1}: ${reason}` })

  for (let i = 0; i <= text.length; i++) {
    const char = text[i]
    if (quoted) {
      if (char === undefined) return yield* invalid("unterminated quoted field")
      if (char !== '"') cell += char
      else if (text[i + 1] === '"') {
        cell += '"'
        i++
      } else {
        quoted = false
        closed = true
      }
    } else if (char === "," || char === "\n" || char === "\r" || char === undefined) {
      if (char === "\r" && text[i + 1] === "\n") i++
      if (char !== "," && !closed && !cells.length && !cell) continue
      cells.push(cell)
      cell = ""
      closed = false
      if (char === ",") continue
      if (!headers) {
        if (cells.some(key => !key.trim()) || new Set(cells).size !== cells.length) {
          return yield* invalid("column names must be nonempty and unique")
        }
        headers = cells
      } else {
        if (cells.length !== headers.length) return yield* invalid(`expected ${headers.length} cells, found ${cells.length}`)
        rows.push(Object.fromEntries(headers.map((name, index) => [name, scalar(cells[index]!)])))
      }
      cells = []
    } else if (closed) {
      return yield* invalid("unexpected text after closing quote")
    } else if (char === '"') {
      if (cell) return yield* invalid("unexpected quote")
      quoted = true
    } else cell += char
  }
  if (!headers) return yield* invalid("missing header")
  return rows
})

/**
 * A dynamic source must be decoded before planning. Inspect every row once
 * so sparse fields are optional and later nulls or mixed values survive
 * rendering. Mixed and nested values can be projected but not ordered.
 */
export const inferElement = (rows: ReadonlyArray<Row>): Element => {
  const fields = new Map<string, { schema?: Schema.Top; nullable: boolean; seen: number }>()
  for (const row of rows) {
    for (const [name, value] of Object.entries(row)) {
      const field = fields.get(name) ?? { nullable: false, seen: 0 }
      field.seen++
      if (value === null) field.nullable = true
      else {
        const schema = typeof value === "string" ? Schema.String
          : typeof value === "number" ? Schema.Number
          : typeof value === "boolean" ? Schema.Boolean
          : Schema.Json
        field.schema = !field.schema || field.schema === schema ? schema : Schema.Json
      }
      fields.set(name, field)
    }
  }
  const properties = Array.from(fields, ([name, { schema = Schema.Json, nullable, seen }]) => {
    const type = nullable ? Schema.NullOr(schema) : schema
    return [name, seen < rows.length ? Schema.optionalKey(type) : type] as const
  })
  return Option.getOrThrow(elementOf(Schema.Struct(Object.fromEntries(properties)).ast))
}

export const open = Command.make({
  name: "open",
  description: "Read JSON objects or a CSV file with a header as typed rows",
  input: cat.input,
  output: Schema.Array(Schema.JsonObject),
  error: Schema.Union([FileSystemError, InputError]),
  arguments: cat.arguments,
  capabilities: ["read-files"],
  execute: Effect.fnUntraced(function* ({ path }) {
    const text = yield* cat.execute({ path })
    return yield* (/\.csv$/i.test(path) ? parseCsv(text) : parseJson(text, "open"))
  })
})
