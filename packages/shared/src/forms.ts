// Forms: named sets of declared fields on a Project that sites send Submissions to (ADR 0006).
import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema, OpenApi } from "effect/http-api"
import { EnvironmentId, EnvironmentNotFound, ProjectId, ProjectNotFound, ProjectOwnerRequired } from "./domain.ts"
import { OriginNotAllowed, UnknownKey } from "./ingest.ts"
import { MemberAuth } from "./members.ts"

export const FormId = Schema.String.pipe(Schema.brand("FormId"))
export type FormId = typeof FormId.Type

export const SubmissionId = Schema.String.pipe(Schema.brand("SubmissionId"))
export type SubmissionId = typeof SubmissionId.Type

/**
 * A Form's URL name or a field name: up to 64 lowercase letters, digits, `-` and `_`. Names
 * starting with `_` are reserved for Flock (such as the honeypot field).
 */
export const FormName = Schema.String.check(
  Schema.isPattern(/^[a-z0-9-][a-z0-9_-]{0,63}$/, {
    expected: "a name: up to 64 lowercase letters, digits, - or _, not starting with _ (reserved for Flock)"
  })
)
export const FieldName = FormName

/** Required: up to 100 characters, no leading or trailing spaces. */
export const FormLabel = Schema.String.check(Schema.isTrimmed(), Schema.isNonEmpty(), Schema.isMaxLength(100))

export const FieldType = Schema.Literals(["text", "long_text", "email", "url", "number", "checkbox", "json"])
export type FieldType = typeof FieldType.Type

/** Field types whose max length an owner sets: the default, and the hard ceiling. */
export const MAX_LENGTH: Readonly<Record<"text" | "long_text", { readonly default: number; readonly ceiling: number }>> = {
  text: { default: 200, ceiling: 1_000 },
  long_text: { default: 5_000, ceiling: 20_000 }
}

/** The most a JSON field's value may take, serialized as UTF-8. */
export const JSON_FIELD_MAX_BYTES = 8 * 1024

export const hasMaxLength = (type: FieldType): type is "text" | "long_text" => type === "text" || type === "long_text"

export const FormField = Schema.Struct({
  name: Schema.String,
  type: FieldType,
  /** A Submission must have a value: non-empty for text types, `true` for a checkbox. */
  required: Schema.Boolean,
  /** The most characters a value may have, for `text` and `long_text`; null for other types. */
  maxLength: Schema.NullOr(Schema.Number)
})
export type FormField = typeof FormField.Type

export const NewFormField = Schema.Struct({
  name: FieldName,
  type: FieldType,
  /** Defaults to false. */
  required: Schema.optional(Schema.Boolean),
  /** Only for `text` (default 200, up to 1,000) and `long_text` (default 5,000, up to 20,000). */
  maxLength: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)))
})
export type NewFormField = typeof NewFormField.Type

export const Form = Schema.Struct({
  id: FormId,
  /** The URL name: fixed once created. Sites submit to it. */
  name: Schema.String,
  label: Schema.String,
  /** In the order they were declared. */
  fields: Schema.Array(FormField),
  createdAt: Schema.DateTimeUtcFromString
})
export type Form = typeof Form.Type

export const NewForm = Schema.Struct({
  name: FormName,
  label: FormLabel,
  fields: Schema.Array(NewFormField)
})
export type NewForm = typeof NewForm.Type

export class FormNotFound extends Schema.TaggedError<FormNotFound>()(
  "FormNotFound",
  { name: Schema.String },
  { httpApiStatus: 404 }
) {}

/** Another Form in the Project already has this URL name. */
export class FormNameTaken extends Schema.TaggedError<FormNameTaken>()(
  "FormNameTaken",
  { name: Schema.String },
  { httpApiStatus: 409 }
) {}

/** A Form definition that breaks a rule the schema can't express, such as two fields with one name. */
export class FormInvalid extends Schema.TaggedError<FormInvalid>()(
  "FormInvalid",
  { field: Schema.NullOr(Schema.String), message: Schema.String },
  { httpApiStatus: 400 }
) {}

/** A Submission's values as stored: JSON values keyed by field name. Fields left empty are absent. */
export const SubmissionValues = Schema.Record(Schema.String, Schema.Unknown)
export type SubmissionValues = typeof SubmissionValues.Type

/** One Submission as Members see it. No IP address or user agent is ever kept. */
export const Submission = Schema.Struct({
  id: SubmissionId,
  receivedAt: Schema.DateTimeUtcFromString,
  values: SubmissionValues,
  /** The page it was sent from, if known. */
  pageUrl: Schema.NullOr(Schema.String),
  /** ISO country code from GeoIP, if known. */
  country: Schema.NullOr(Schema.String),
  /**
   * The sender's Visitor ID (it opens the Visitor profile), when the browser script sent it in
   * persistent Tracking mode; it follows the device if it identifies later. Null otherwise.
   */
  visitorId: Schema.NullOr(Schema.String),
  /** The sender's Session at the time, if that Visitor had one in the last 30 minutes; null otherwise. */
  sessionId: Schema.NullOr(Schema.String)
})
export type Submission = typeof Submission.Type

export const SubmissionList = Schema.Struct({
  submissions: Schema.Array(Submission),
  /** Pass as `cursor` for the next (older) page; null on the last page. */
  nextCursor: Schema.NullOr(Schema.String)
})
export type SubmissionList = typeof SubmissionList.Type

/**
 * The honeypot field: Flock's own field (reserved `_` name) that people never see and so leave
 * empty, while naive bots fill it in. A Submission with it filled looks accepted but is dropped.
 * The browser script always sends it empty; the plain HTML snippet has it as a hidden input.
 */
export const HONEYPOT_FIELD = "_website"

/**
 * What a site sends: the values by field name, the page it was sent from and, from the browser
 * script in persistent Tracking mode, the Visitor ID it sends Events as (`distinct_id`).
 */
export const SubmitPayload = Schema.Struct({
  values: SubmissionValues,
  pageUrl: Schema.optional(Schema.String),
  /** Ignored unless the Project is in persistent Tracking mode. */
  distinctId: Schema.optional(Schema.String),
  /** The honeypot field (HONEYPOT_FIELD), sent empty. */
  [HONEYPOT_FIELD]: Schema.optional(Schema.String)
})
export type SubmitPayload = typeof SubmitPayload.Type

/** Why a Submission was turned away. */
export const SubmissionErrorCode = Schema.Literals(["unknown_field", "required", "wrong_type", "too_long"])
export type SubmissionErrorCode = typeof SubmissionErrorCode.Type

/** A Submission whose values don't fit the Form, naming the first field that doesn't. */
export class SubmissionInvalid extends Schema.TaggedError<SubmissionInvalid>()(
  "SubmissionInvalid",
  { code: SubmissionErrorCode, field: Schema.String, message: Schema.String },
  { httpApiStatus: 400 }
) {}

/** One IP sent too many Submissions to an Environment in the last minute (SUBMIT_RATE_LIMIT). */
export class TooManySubmissions extends Schema.TaggedError<TooManySubmissions>()(
  "TooManySubmissions",
  { message: Schema.String },
  { httpApiStatus: 429 }
) {}

/** How many Submissions one IP may send to one Environment each minute. */
export const SUBMIT_RATE_LIMIT = 10

/** A Project's Forms. Anyone the Project is shared with reads them; only owners create them. */
export class FormsGroup extends HttpApiGroup.make("forms")
  .add(
    /** The Project's Forms, by URL name. */
    HttpApiEndpoint.get("list", "/projects/:projectId/forms", {
      params: { projectId: ProjectId },
      success: Schema.Array(Form),
      error: ProjectNotFound
    }),
    HttpApiEndpoint.get("get", "/projects/:projectId/forms/:formName", {
      params: { projectId: ProjectId, formName: Schema.String },
      success: Form,
      error: [ProjectNotFound, FormNotFound]
    }),
    HttpApiEndpoint.post("create", "/projects/:projectId/forms", {
      params: { projectId: ProjectId },
      payload: NewForm,
      success: Form,
      error: [ProjectNotFound, ProjectOwnerRequired, FormNameTaken, FormInvalid]
    }),
    /** A Form's Submissions in one Environment, newest first, 50 a page. */
    HttpApiEndpoint.get("submissions", "/environments/:environmentId/forms/:formName/submissions", {
      params: { environmentId: EnvironmentId, formName: Schema.String },
      query: { cursor: Schema.optional(Schema.String) },
      success: SubmissionList,
      error: [EnvironmentNotFound, FormNotFound]
    })
  )
  .middleware(MemberAuth)
  .prefix("/api")
  .annotateMerge(OpenApi.annotations({ title: "Forms" })) {}

/**
 * Public: sites send Submissions here, keyed by the Environment key and the Form's URL name.
 * Only from an allowed origin of the Environment: a request without an Origin, or to an
 * Environment with no allowed origins, is refused (ADR 0006).
 */
export class SubmitGroup extends HttpApiGroup.make("submit")
  .add(
    HttpApiEndpoint.post("send", "/api/forms/:key/:formName/submissions", {
      params: { key: Schema.String, formName: Schema.String },
      // JSON either way: text/plain lets the browser script post cross-origin without a preflight.
      payload: [SubmitPayload, SubmitPayload.pipe(HttpApiSchema.asJson({ contentType: "text/plain" }))],
      success: Schema.Struct({ id: SubmissionId }),
      error: [UnknownKey, OriginNotAllowed, TooManySubmissions, FormNotFound, SubmissionInvalid]
    })
  )
  .annotateMerge(OpenApi.annotations({ title: "Submit" })) {}
