import { ByteSize, DateTime, Duration, Effect, Option, Schema, SchemaAST, Stream, Tracer } from "effect"
import { InputError } from "./errors"
import * as Stages from "./stages"
import { type Unit, unitAnnotation } from "./units"

/**
 * Plans a shell pipeline against the schema of the elements it carries.
 * Planning happens before the source command runs: an unknown field, a
 * comparison that does not fit the field or a literal that does not decode
 * is an InputError that names the field.
 */

export type Row = { readonly [field: string]: unknown }

export type Kind =
  | { readonly _tag: "number"; readonly unit: Unit | undefined }
  | { readonly _tag: "string" }
  | { readonly _tag: "literal"; readonly values: ReadonlyArray<SchemaAST.LiteralValue> }
  | { readonly _tag: "boolean" }
  | { readonly _tag: "datetime" }
  | { readonly _tag: "other" }

export interface Field {
  readonly name: string
  readonly kind: Kind
  readonly nullable: boolean
  readonly signature: SchemaAST.PropertySignature
}

/** The record type a pipeline stage sees: its AST and the fields derived from it. */
export interface Element {
  readonly ast: SchemaAST.Objects
  readonly fields: ReadonlyArray<Field>
}

const unitOf = (ast: SchemaAST.AST): Unit | undefined => {
  const unit = SchemaAST.resolve(ast)?.[unitAnnotation]
  return unit === "bytes" || unit === "seconds" ? unit : undefined
}

const kindOf = (ast: SchemaAST.AST): { readonly kind: Kind; readonly nullable: boolean } => {
  const type = SchemaAST.toType(ast)
  if (SchemaAST.isUnion(type)) {
    const present = type.types.filter(member => !SchemaAST.isNull(member) && !SchemaAST.isUndefined(member))
    const nullable = present.length < type.types.length
    if (present.length === 1) return { kind: kindOf(present[0]!).kind, nullable }
    if (present.every(SchemaAST.isLiteral)) return { kind: { _tag: "literal", values: present.map(member => member.literal) }, nullable }
    return { kind: { _tag: "other" }, nullable }
  }
  if (SchemaAST.isNumber(type)) return { kind: { _tag: "number", unit: unitOf(ast) ?? unitOf(type) }, nullable: false }
  if (SchemaAST.isString(type)) return { kind: { _tag: "string" }, nullable: false }
  if (SchemaAST.isBoolean(type)) return { kind: { _tag: "boolean" }, nullable: false }
  if (SchemaAST.isLiteral(type)) return { kind: { _tag: "literal", values: [type.literal] }, nullable: false }
  if (SchemaAST.isDeclaration(type) && SchemaAST.resolve(type)?.expected === "DateTime.Utc") {
    return { kind: { _tag: "datetime" }, nullable: false }
  }
  return { kind: { _tag: "other" }, nullable: false }
}

const element = (ast: SchemaAST.Objects): Element => ({
  ast,
  fields: ast.propertySignatures.map(signature => ({
    name: String(signature.name),
    ...kindOf(signature.type),
    // An optional key can be missing, which compares like null.
    nullable: kindOf(signature.type).nullable || SchemaAST.isOptional(signature.type),
    signature
  }))
})

/** The element of a command's output: the items of an array of records, or a single record. */
export const elementOf = (output: SchemaAST.AST): Option.Option<Element & { readonly list: boolean }> => {
  if (SchemaAST.isArrays(output) && output.elements.length === 0 && output.rest.length === 1) {
    const item = output.rest[0]!
    return SchemaAST.isObjects(item) ? Option.some({ ...element(item), list: true }) : Option.none()
  }
  return SchemaAST.isObjects(output) ? Option.some({ ...element(output), list: false }) : Option.none()
}

/** A schema for an array of elements, used to encode pipeline results. */
export const arrayOf = (element: Element) => Schema.Array(Schema.make<Schema.Codec<Row>>(element.ast))

const describeKind = (field: Field) => {
  const { kind } = field
  switch (kind._tag) {
    case "number": return kind.unit === "bytes" ? "a size in bytes" : kind.unit === "seconds" ? "a duration in seconds" : "a number"
    case "string": return "text"
    case "literal": return `one of ${kind.values.join(", ")}`
    case "boolean": return "true or false"
    case "datetime": return "a date and time"
    case "other": return "not comparable"
  }
}

const comparisons = (kind: Kind): ReadonlyArray<Stages.Comparison> => {
  switch (kind._tag) {
    case "number":
    case "datetime": return ["=", "!=", "<", "<=", ">", ">="]
    case "string": return ["=", "!=", "~"]
    case "literal":
    case "boolean": return ["=", "!="]
    case "other": return []
  }
}

const shortDurations: Record<string, number> = { ms: 0.001, s: 1, m: 60, h: 3600, d: 86400, w: 604800 }

const decodeNumber = (kind: Extract<Kind, { _tag: "number" }>, text: string): Option.Option<number> => {
  const plain = Number(text)
  if (text.trim() !== "" && Number.isFinite(plain)) return Option.some(plain)
  // ByteSize spells the SI kilobyte kB; accept the common KB as well.
  if (kind.unit === "bytes") return Option.map(ByteSize.fromString(text.replace(/KB$/, "kB")), ByteSize.toNumberUnsafe)
  if (kind.unit === "seconds") {
    const short = /^(\d+(?:\.\d+)?)(ms|s|m|h|d|w)$/.exec(text)
    if (short) return Option.some(Number(short[1]) * shortDurations[short[2]!]!)
    return Option.map(Duration.fromInput(text as Duration.Input), Duration.toSeconds)
  }
  return Option.none()
}

const examples: Record<string, string> = {
  bytes: "a number of bytes or a size such as 100MB or 4KiB",
  seconds: "a number of seconds or a duration such as 90s, 5m or \"2 hours\""
}

/** Decodes a filter literal according to the field's schema. */
export const decodeLiteral = (stage: string, field: Field, text: string): Effect.Effect<unknown, InputError> => {
  const invalid = (expected: string) =>
    Effect.fail(new InputError({ command: stage, message: `${field.name} expects ${expected}, got "${text}"` }))
  if (field.nullable && text === "null") return Effect.succeed(null)
  const { kind } = field
  switch (kind._tag) {
    case "number":
      return Option.match(decodeNumber(kind, text), {
        onNone: () => invalid(kind.unit ? examples[kind.unit]! : "a number"),
        onSome: Effect.succeed
      })
    case "string":
      return Effect.succeed(text)
    case "literal":
      return Option.match(Option.fromNullishOr(kind.values.find(value => String(value) === text)), {
        onNone: () => invalid(`one of ${kind.values.join(", ")}`),
        onSome: Effect.succeed
      })
    case "boolean":
      return text === "true" || text === "false" ? Effect.succeed(text === "true") : invalid("true or false")
    case "datetime":
      return Option.match(DateTime.make(text), { onNone: () => invalid("an ISO date and time"), onSome: Effect.succeed })
    case "other":
      return invalid("nothing: it cannot be compared")
  }
}

export type Format = "table" | "json" | "csv" | "text"
const formats: ReadonlyArray<Format> = ["table", "json", "csv", "text"]
export const stageNames = [
  "filter", "sort", "select", "take", "skip", "reverse", "unique", "count", "sum", "avg", "group-by", "describe",
  "from-json", "save", ...formats
]

/** Every stage keeps the error and service types of its input stream. */
type Transform = <E, R>(stream: Stream.Stream<Row, E, R>) => Stream.Stream<Row, E, R>

export interface Plan {
  /** The element after all stages, for example narrowed by select. */
  readonly element: Element
  readonly stages: ReadonlyArray<Transform>
  /** Each stage as written, such as `take 2`, for its trace span. */
  readonly labels: ReadonlyArray<string>
  readonly format: Format
  /** True when the pipeline only chooses a renderer. */
  readonly renderOnly: boolean
}

const fail = (stage: string, message: string) => Effect.fail(new InputError({ command: stage, message }))

const lookupField = (stage: string, current: Element, name: string | undefined) => {
  if (name === undefined) return fail(stage, `missing field name; fields are ${current.fields.map(field => field.name).join(", ")}`)
  const field = current.fields.find(field => field.name === name)
  return field
    ? Effect.succeed(field)
    : fail(stage, `no field "${name}"; fields are ${current.fields.map(field => field.name).join(", ")}`)
}

/** Checks every stage against the element schema and builds the stream transforms. */
export const plan = Effect.fnUntraced(function* (source: Element, segments: ReadonlyArray<ReadonlyArray<string>>) {
  let current = source
  const stages: Array<Transform> = []
  let format: Format | undefined

  const labels: Array<string> = []
  for (const [name, ...args] of segments) {
    if (name === undefined) return yield* fail("pipeline", "empty stage")
    if (format !== undefined) return yield* fail(format, "must be the last stage")
    switch (name) {
      case "filter": {
        const [fieldName, comparison, literal, ...extra] = args
        const field = yield* lookupField(name, current, fieldName)
        const allowed = comparisons(field.kind)
        if (comparison === undefined || literal === undefined || extra.length > 0) {
          return yield* fail(name, "usage: filter <field> <comparison> <value>")
        }
        if (allowed.length === 0) return yield* fail(name, `${field.name} cannot be compared`)
        if (!(allowed as ReadonlyArray<string>).includes(comparison)) {
          return yield* fail(name, `${field.name} is ${describeKind(field)}; use ${allowed.join(", ")}`)
        }
        const value = yield* decodeLiteral(name, field, literal)
        stages.push(Stages.filter<Row, string>(field.name, comparison as Stages.Comparison, value))
        break
      }
      case "sort": {
        const [fieldName, direction = "asc", ...extra] = args
        const field = yield* lookupField(name, current, fieldName)
        if (field.kind._tag === "other") return yield* fail(name, `${field.name} cannot be sorted`)
        if ((direction !== "asc" && direction !== "desc") || extra.length > 0) {
          return yield* fail(name, "usage: sort <field> [asc|desc]")
        }
        stages.push(Stages.sort<Row, string>(field.name, direction))
        break
      }
      case "select": {
        if (args.length === 0) return yield* fail(name, "usage: select <field>...")
        const fields: Array<Field> = []
        for (const fieldName of args) {
          const field = yield* lookupField(name, current, fieldName)
          if (!fields.includes(field)) fields.push(field)
        }
        current = element(new SchemaAST.Objects(fields.map(field => field.signature), [], undefined))
        stages.push(Stages.select<Row, string>(fields.map(field => field.name)))
        break
      }
      case "skip":
      case "take": {
        const [count, ...extra] = args
        if (!count || !/^\d+$/.test(count) || !Number.isSafeInteger(Number(count)) || extra.length > 0) {
          return yield* fail(name, `usage: ${name} <count>, with a whole number`)
        }
        stages.push(name === "take" ? Stages.take(Number(count)) : Stages.skip(Number(count)))
        break
      }
      case "unique": {
        if (args.length > 1) return yield* fail(name, "usage: unique [field]")
        const keys = args.length ? [(yield* lookupField(name, current, args[0])).name] : current.fields.map(f => f.name)
        stages.push(Stages.unique(keys))
        break
      }
      case "reverse":
      case "count":
      case "describe": {
        if (args.length) return yield* fail(name, `${name} takes no arguments`)
        if (name === "reverse") stages.push(Stages.reverse)
        else if (name === "count") {
          current = element(Schema.Struct({ count: Schema.Int }).ast)
          stages.push(Stages.count)
        } else {
          const metadata = current.fields.map(field => ({
            name: field.name,
            type: field.kind._tag === "number" ? field.kind.unit ?? "number" : field.kind._tag,
            nullable: field.nullable
          }))
          current = element(Schema.Struct({ name: Schema.String, type: Schema.String, nullable: Schema.Boolean }).ast)
          stages.push(() => Stream.fromIterable(metadata))
        }
        break
      }
      case "group-by":
      case "sum":
      case "avg": {
        if (args.length !== 1) return yield* fail(name, `usage: ${name} <field>`)
        const field = yield* lookupField(name, current, args[0])
        if (name === "group-by") {
          if (field.kind._tag === "other") return yield* fail(name, `${field.name} cannot be grouped`)
          current = element(new SchemaAST.Objects([
            new SchemaAST.PropertySignature(field.name === "count" ? "key" : field.name, field.signature.type),
            new SchemaAST.PropertySignature("count", Schema.Int.ast)
          ], [], undefined))
          stages.push(Stages.groupBy(field.name))
        } else {
          if (field.kind._tag !== "number") return yield* fail(name, `${field.name} must be numeric`)
          const value = field.kind.unit ? Schema.Number.annotate({ [unitAnnotation]: field.kind.unit }) : Schema.Number
          current = element(name === "sum"
            ? Schema.Struct({ sum: value }).ast
            : Schema.Struct({ avg: Schema.NullOr(value) }).ast)
          stages.push(Stages.aggregate(name, field.name))
        }
        break
      }
      default: {
        const renderer = formats.find(candidate => candidate === name)
        if (renderer === undefined) return yield* fail(name, `unknown stage; stages are ${stageNames.join(", ")}`)
        if (args.length > 0) return yield* fail(name, `${name} takes no arguments`)
        format = renderer
      }
    }
    if (stages.length > labels.length) labels.push([name, ...args].join(" "))
  }
  return { element: current, stages, labels, format: format ?? "table", renderOnly: stages.length === 0 } satisfies Plan
})

/**
 * Chains the stages onto the source. Each stage runs in a span named after
 * it; with a parent, the stage spans are siblings under it instead of each
 * stage's span containing the stages before it.
 */
export const apply = <E, R>(plan: Plan, source: Stream.Stream<Row, E, R>, parent?: Tracer.AnySpan): Stream.Stream<Row, E, R> =>
  plan.stages.reduce(
    (stream, stage, index) => stage(stream).pipe(Stream.withSpan(plan.labels[index]!, { parent })),
    parent === undefined ? source : source.pipe(Stream.provideService(Tracer.ParentSpan, parent))
  )
