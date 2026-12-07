import { Schema } from "effect"

/** Annotation key that tells adapters how to read and write a number field. */
export const unitAnnotation = "effectos/unit"
export type Unit = "bytes" | "seconds"

/** A whole number of bytes. Pipelines accept literals such as `100MB` or `4KiB`. */
export const Bytes = Schema.Int.annotate({ [unitAnnotation]: "bytes" satisfies Unit })

/** A number of seconds. Pipelines accept literals such as `90s`, `5m` or `2 hours`. */
export const Seconds = Schema.Number.annotate({ [unitAnnotation]: "seconds" satisfies Unit })
