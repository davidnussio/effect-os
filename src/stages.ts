import { DateTime, Effect, Predicate, Stream } from "effect"

/**
 * Pipeline stages over typed streams. Each stage takes a stream of records
 * and returns a stream; none of them formats or parses text. The shell
 * builds them after checking field names against the element schema.
 */

export type Comparison = "=" | "!=" | "<" | "<=" | ">" | ">=" | "~"
export type Direction = "asc" | "desc"

const comparable = (value: unknown): unknown =>
  DateTime.isDateTime(value) ? DateTime.toEpochMillis(value) : value

/** Orders numbers, strings, booleans and DateTime values. Missing values sort last. */
export const compare = (left: unknown, right: unknown): number => {
  const a = comparable(left)
  const b = comparable(right)
  if (a === b) return 0
  if (a === null || a === undefined) return 1
  if (b === null || b === undefined) return -1
  if (Predicate.isString(a) && Predicate.isString(b)) return a < b ? -1 : 1
  if (Predicate.isNumber(a) && Predicate.isNumber(b)) return a - b
  if (Predicate.isBoolean(a) && Predicate.isBoolean(b)) return a ? 1 : -1
  return String(a) < String(b) ? -1 : 1
}

export const matches = (value: unknown, comparison: Comparison, literal: unknown): boolean => {
  if (comparison === "~") return Predicate.isString(value) && Predicate.isString(literal) && value.includes(literal)
  if (comparison === "=") return compare(value, literal) === 0
  if (comparison === "!=") return compare(value, literal) !== 0
  // An ordering never holds for a missing value.
  if (value === null || value === undefined) return false
  const order = compare(value, literal)
  switch (comparison) {
    case "<": return order < 0
    case "<=": return order <= 0
    case ">": return order > 0
    case ">=": return order >= 0
  }
}

export const filter = <A, K extends keyof A>(field: K, comparison: Comparison, literal: A[K] | null) =>
  <E, R>(self: Stream.Stream<A, E, R>): Stream.Stream<A, E, R> =>
    Stream.filter(self, element => matches(element[field], comparison, literal))

/** Sorting needs every element, so this stage collects the stream first. */
export const sort = <A, K extends keyof A>(field: K, direction: Direction = "asc") =>
  <E, R>(self: Stream.Stream<A, E, R>): Stream.Stream<A, E, R> =>
    Stream.unwrap(Effect.map(Stream.runCollect(self), elements => {
      const sign = direction === "asc" ? 1 : -1
      // Array.prototype.sort is stable, so equal keys keep their source order.
      return Stream.fromIterable([...elements].sort((a, b) => sign * compare(a[field], b[field])))
    }))

export const select = <A, const K extends keyof A>(fields: ReadonlyArray<K>) =>
  <E, R>(self: Stream.Stream<A, E, R>): Stream.Stream<Pick<A, K>, E, R> =>
    Stream.map(self, element => {
      const picked: Partial<Pick<A, K>> = {}
      for (const field of fields) picked[field] = element[field]
      return picked as Pick<A, K>
    })

/** Ends the stream after `count` elements, which also stops the stages before it. */
export const take = (count: number) =>
  <A, E, R>(self: Stream.Stream<A, E, R>): Stream.Stream<A, E, R> => Stream.take(self, count)
