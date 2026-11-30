// Submission validation: a site's values + the Form's fields -> the values to keep, or the first
// field that doesn't fit. Pure, so plain HTML posts (#54) can share it after converting strings.
import { type FormField, JSON_FIELD_MAX_BYTES, SubmissionInvalid, type SubmissionValues } from "@flock/shared"
import { Result } from "effect"

const EMAIL_MAX = 254
const URL_MAX = 2_048
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

const invalid = (code: SubmissionInvalid["code"], field: string, message: string) =>
  Result.fail(new SubmissionInvalid({ code, field, message }))

const isHttpUrl = (value: string) => {
  try {
    const url = new URL(value)
    return url.protocol === "http:" || url.protocol === "https:"
  } catch {
    return false
  }
}

/** One field's value, or why it doesn't fit. `undefined` keeps nothing for an empty optional field. */
const checkValue = (field: FormField, value: unknown): Result.Result<unknown, SubmissionInvalid> => {
  const { name } = field
  const wrongType = (expected: string) => invalid("wrong_type", name, `"${name}" must be ${expected}`)
  const tooLong = (max: number, unit = "characters") => invalid("too_long", name, `"${name}" is longer than ${max} ${unit}`)
  switch (field.type) {
    case "text":
    case "long_text":
      if (typeof value !== "string") return wrongType("text")
      if (value.length > field.maxLength!) return tooLong(field.maxLength!)
      return Result.succeed(value)
    case "email":
      if (typeof value !== "string" || !EMAIL.test(value)) return wrongType("an email address")
      if (value.length > EMAIL_MAX) return tooLong(EMAIL_MAX)
      return Result.succeed(value)
    case "url":
      if (typeof value !== "string" || !isHttpUrl(value)) return wrongType("an http or https URL")
      if (value.length > URL_MAX) return tooLong(URL_MAX)
      return Result.succeed(value)
    case "number":
      if (typeof value !== "number" || !Number.isFinite(value)) return wrongType("a number")
      return Result.succeed(value)
    case "checkbox":
      if (typeof value !== "boolean") return wrongType("true or false")
      return Result.succeed(value)
    case "json":
      if (Buffer.byteLength(JSON.stringify(value), "utf8") > JSON_FIELD_MAX_BYTES) return tooLong(JSON_FIELD_MAX_BYTES, "bytes")
      return Result.succeed(value)
  }
}

/** A value that counts as not given: missing, null, an empty string, or an unchecked checkbox. */
const isEmpty = (field: FormField, value: unknown) =>
  value === undefined || value === null || value === "" || (field.type === "checkbox" && value === false)

/**
 * The values to keep for a Submission: each declared field's value, with empty ones left out.
 * Fails on the first unknown field, then the first field (in declared order) that is required
 * but empty or doesn't fit its type and length.
 */
export const validateSubmission = (
  fields: ReadonlyArray<FormField>,
  values: SubmissionValues
): Result.Result<Record<string, unknown>, SubmissionInvalid> => {
  const byName = new Map(fields.map((field) => [field.name, field]))
  const unknown = Object.keys(values).find((name) => !byName.has(name))
  if (unknown !== undefined) return invalid("unknown_field", unknown, `The Form has no field "${unknown}"`)
  const kept: Record<string, unknown> = {}
  for (const field of fields) {
    const value = values[field.name]
    if (isEmpty(field, value)) {
      if (field.required) return invalid("required", field.name, `"${field.name}" is required`)
      if (value === false) kept[field.name] = false
      continue
    }
    const checked = checkValue(field, value)
    if (Result.isFailure(checked)) return Result.fail(checked.failure)
    kept[field.name] = checked.success
  }
  return Result.succeed(kept)
}
