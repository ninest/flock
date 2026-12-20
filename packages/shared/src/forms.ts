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

/** Public: anyone may read its visible Submissions through the read API. Private: only Members. */
export const FormVisibility = Schema.Literals(["public", "private"])
export type FormVisibility = typeof FormVisibility.Type

/**
 * A public Form's Moderation: `hold` keeps new Submissions from the read API until an owner
 * approves them (the default); `show` makes them visible straight away.
 */
export const Moderation = Schema.Literals(["hold", "show"])
export type Moderation = typeof Moderation.Type

/**
 * Where a Submission stands in Moderation: `held` for approval, `visible` (the read API shows it
 * if its Form is public), or `hidden` by an owner. Deleting a Submission removes it outright.
 */
export const SubmissionStatus = Schema.Literals(["held", "visible", "hidden"])
export type SubmissionStatus = typeof SubmissionStatus.Type

/**
 * What an owner does to Submissions: `approve` a held one, `hide` a held or visible one, `unhide`
 * a hidden one, or `delete` any for good. Submissions not in a state the action applies to are
 * left as they are.
 */
export const ModerationAction = Schema.Literals(["approve", "hide", "unhide", "delete"])
export type ModerationAction = typeof ModerationAction.Type

/** The most Submissions one moderation request acts on. */
export const MODERATE_MAX = 500

export const Moderate = Schema.Struct({
  action: ModerationAction,
  ids: Schema.Array(Schema.String).check(Schema.isMinLength(1), Schema.isMaxLength(MODERATE_MAX))
})
export type Moderate = typeof Moderate.Type

export const hasMaxLength = (type: FieldType): type is "text" | "long_text" => type === "text" || type === "long_text"

export const FormField = Schema.Struct({
  name: Schema.String,
  type: FieldType,
  /** A Submission must have a value: non-empty for text types, `true` for a checkbox. */
  required: Schema.Boolean,
  /** The most characters a value may have, for `text` and `long_text`; null for other types. */
  maxLength: Schema.NullOr(Schema.Number),
  /** A Private field: on a public Form, only Members ever see its values. */
  private: Schema.Boolean,
  /**
   * Removed by an owner: new Submissions can't have it and the read API never shows it, but the
   * values already sent stay, and Members still see them. Its name can't be used again, by a new
   * field or a renamed one.
   */
  removed: Schema.Boolean
})
export type FormField = typeof FormField.Type

/**
 * Whether a kept value is of the field's current type. A value sent before the field's type
 * changed may not be (ADR 0010); it is still kept, and shown as it was sent.
 */
export const fitsType = (type: FieldType, value: unknown): boolean => {
  switch (type) {
    case "text":
    case "long_text":
    case "email":
    case "url":
      return typeof value === "string"
    case "number":
      return typeof value === "number"
    case "checkbox":
      return typeof value === "boolean"
    case "json":
      return true
  }
}

/** The fields Submissions are sent with now: all but the removed ones. */
export const currentFields = (fields: ReadonlyArray<FormField>): ReadonlyArray<FormField> => fields.filter((field) => !field.removed)

export const NewFormField = Schema.Struct({
  name: FieldName,
  type: FieldType,
  /** Defaults to false. */
  required: Schema.optional(Schema.Boolean),
  /** Only for `text` (default 200, up to 1,000) and `long_text` (default 5,000, up to 20,000). */
  maxLength: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  /** A Private field. Defaults to false. */
  private: Schema.optional(Schema.Boolean)
})
export type NewFormField = typeof NewFormField.Type

export const Form = Schema.Struct({
  id: FormId,
  /** The URL name: fixed once created. Sites submit to it. */
  name: Schema.String,
  label: Schema.String,
  visibility: FormVisibility,
  /** Whether new Submissions are held for approval or shown straight away; matters on public Forms. */
  moderation: Moderation,
  /** In the order they were declared. */
  fields: Schema.Array(FormField),
  /** Where a plain HTML `<form>` post lands afterwards; null sends it back to the page it came from. */
  redirectUrl: Schema.NullOr(Schema.String),
  createdAt: Schema.DateTimeUtcFromString
})
export type Form = typeof Form.Type

export const NewForm = Schema.Struct({
  name: FormName,
  label: FormLabel,
  /** Defaults to private. */
  visibility: Schema.optional(FormVisibility),
  /** Defaults to `hold`. */
  moderation: Schema.optional(Moderation),
  fields: Schema.Array(NewFormField)
})
export type NewForm = typeof NewForm.Type

/** An absolute http or https URL, such as a thank-you page. */
export const HttpUrl = Schema.String.check(
  Schema.makeFilter((value) => {
    try {
      const url = new URL(value)
      return url.protocol === "http:" || url.protocol === "https:"
    } catch {
      return false
    }
  }, { expected: "an absolute http or https URL" }),
  Schema.isMaxLength(2_048)
)

/**
 * What an owner changes on a Form; settings left out stay as they are. Its URL name never changes:
 * a different `name` is refused (FormInvalid), since sites hard-code it.
 */
export const FormChanges = Schema.Struct({
  /** Only the Form's current URL name is accepted. */
  name: Schema.optional(Schema.String),
  label: Schema.optional(FormLabel),
  visibility: Schema.optional(FormVisibility),
  /** Applies to Submissions sent from now on. */
  moderation: Schema.optional(Moderation),
  /** Where plain HTML `<form>` posts redirect; null sends them back to the page they came from. */
  redirectUrl: Schema.optional(Schema.NullOr(HttpUrl))
})
export type FormChanges = typeof FormChanges.Type

/**
 * What an owner changes on one field; settings left out stay as they are. A field's settings only
 * decide what new Submissions may send: Submissions already kept keep the values they were sent
 * with (ADR 0010). Renaming moves the field's values in every Submission to the new name.
 */
export const FieldChanges = Schema.Struct({
  /** A name the Form doesn't have and never had (removed fields keep theirs). Sites must send the new name. */
  name: Schema.optional(FieldName),
  /** Older Submissions keep their values as sent, even ones that don't fit the new type. */
  type: Schema.optional(FieldType),
  required: Schema.optional(Schema.Boolean),
  private: Schema.optional(Schema.Boolean),
  /**
   * Only for `text` and `long_text`, up to the type's ceiling. Left out when the type changes to
   * one of those, the field takes that type's default.
   */
  maxLength: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)))
})
export type FieldChanges = typeof FieldChanges.Type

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
  status: SubmissionStatus,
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

/** One Submission as the public read API shows it: no Private fields, no page URL or country. */
export const PublicSubmission = Schema.Struct({
  id: SubmissionId,
  receivedAt: Schema.DateTimeUtcFromString,
  values: SubmissionValues
})
export type PublicSubmission = typeof PublicSubmission.Type

export const PublicSubmissionList = Schema.Struct({
  submissions: Schema.Array(PublicSubmission),
  /** Pass as `_cursor` for the next (older) page; null on the last page. */
  nextCursor: Schema.NullOr(Schema.String)
})
export type PublicSubmissionList = typeof PublicSubmissionList.Type

/** The most Submissions one read API page returns, and how many it returns by default. */
export const PUBLIC_PAGE_SIZE = { default: 20, max: 100 } as const

/** A read API filter on a field the Form has no public, non-JSON field for. */
export class SubmissionFilterInvalid extends Schema.TaggedError<SubmissionFilterInvalid>()(
  "SubmissionFilterInvalid",
  { field: Schema.String, message: Schema.String },
  { httpApiStatus: 400 }
) {}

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

/**
 * A plain HTML `<form>` post: every field as a string, as the browser sends it. Checkboxes are
 * `on` when ticked and absent when not; numbers are parsed from their text.
 */
export const SubmitFormPost = Schema.Record(Schema.String, Schema.String)
export type SubmitFormPost = typeof SubmitFormPost.Type

/**
 * The query parameters a plain HTML post's redirect carries: `flock=success`, or `flock=error`
 * with `flock_code` (a SubmissionErrorCode, or `origin_not_allowed`, `too_many_submissions`,
 * `unknown_key`, `form_not_found`) and `flock_field` when one field is to blame.
 */
export const SUBMIT_MARKER = { status: "flock", code: "flock_code", field: "flock_field" } as const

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

/**
 * How many Submissions each public Form holds for approval in one Environment, by URL name
 * (zero included). Private Forms are left out: nothing is published from them.
 */
export const PendingCounts = Schema.Record(Schema.String, Schema.Number)
export type PendingCounts = typeof PendingCounts.Type

/**
 * How many Submissions each Form has in one Environment, whatever their status, by URL name
 * (zero included). Deleted ones aren't counted.
 */
export const SubmissionCounts = Schema.Record(Schema.String, Schema.Number)
export type SubmissionCounts = typeof SubmissionCounts.Type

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
    /** Owners only. */
    HttpApiEndpoint.patch("update", "/projects/:projectId/forms/:formName", {
      params: { projectId: ProjectId, formName: Schema.String },
      payload: FormChanges,
      success: Form,
      error: [ProjectNotFound, ProjectOwnerRequired, FormNotFound, FormInvalid]
    }),
    /** Owners only. Deletes the Form and its Submissions in every Environment. */
    HttpApiEndpoint.delete("delete", "/projects/:projectId/forms/:formName", {
      params: { projectId: ProjectId, formName: Schema.String },
      error: [ProjectNotFound, ProjectOwnerRequired, FormNotFound]
    }),
    /** Owners only. Submissions sent before it simply lack it. */
    HttpApiEndpoint.post("addField", "/projects/:projectId/forms/:formName/fields", {
      params: { projectId: ProjectId, formName: Schema.String },
      payload: NewFormField,
      success: Form,
      error: [ProjectNotFound, ProjectOwnerRequired, FormNotFound, FormInvalid]
    }),
    /**
     * Owners only. It leaves validation and the read API, but Members still see the values
     * already sent.
     */
    HttpApiEndpoint.delete("removeField", "/projects/:projectId/forms/:formName/fields/:fieldName", {
      params: { projectId: ProjectId, formName: Schema.String, fieldName: Schema.String },
      success: Form,
      error: [ProjectNotFound, ProjectOwnerRequired, FormNotFound, FormInvalid]
    }),
    /** Owners only. Renaming moves the field's values in every Environment's Submissions. */
    HttpApiEndpoint.patch("updateField", "/projects/:projectId/forms/:formName/fields/:fieldName", {
      params: { projectId: ProjectId, formName: Schema.String, fieldName: Schema.String },
      payload: FieldChanges,
      success: Form,
      error: [ProjectNotFound, ProjectOwnerRequired, FormNotFound, FormInvalid]
    }),
    /**
     * A Form's Submissions in one Environment, newest first, 50 a page. `search` keeps those with
     * a field value (removed fields included) containing it, ignoring case.
     */
    HttpApiEndpoint.get("submissions", "/environments/:environmentId/forms/:formName/submissions", {
      params: { environmentId: EnvironmentId, formName: Schema.String },
      query: {
        cursor: Schema.optional(Schema.String),
        status: Schema.optional(SubmissionStatus),
        search: Schema.optional(Schema.String)
      },
      success: SubmissionList,
      error: [EnvironmentNotFound, FormNotFound]
    }),
    /**
     * Every Submission of a Form in one Environment as CSV, oldest first: a column per field in
     * declared order (removed fields too), then `_received_at`, `_page_url`, `_country` and
     * `_status`. Any Member of the Project may export.
     */
    HttpApiEndpoint.get("export", "/environments/:environmentId/forms/:formName/submissions/export", {
      params: { environmentId: EnvironmentId, formName: Schema.String },
      success: Schema.String.pipe(HttpApiSchema.asText({ contentType: "text/csv" })),
      error: [EnvironmentNotFound, FormNotFound]
    }),
    /**
     * Owners only. Approves, hides, unhides or deletes the given Submissions of a Form in one
     * Environment. Any Form's Submissions can be deleted; the other actions matter on public Forms. `changed` counts those the action applied to; unknown IDs are ignored.
     */
    HttpApiEndpoint.post("moderate", "/environments/:environmentId/forms/:formName/submissions/moderate", {
      params: { environmentId: EnvironmentId, formName: Schema.String },
      payload: Moderate,
      success: Schema.Struct({ changed: Schema.Number }),
      error: [EnvironmentNotFound, ProjectOwnerRequired, FormNotFound]
    }),
    /** The Forms list's counts: Submissions per Form in one Environment. */
    HttpApiEndpoint.get("submissionCounts", "/environments/:environmentId/submission-counts", {
      params: { environmentId: EnvironmentId },
      success: SubmissionCounts,
      error: EnvironmentNotFound
    }),
    /** The pending badge: held Submissions per public Form in one Environment. */
    HttpApiEndpoint.get("pending", "/environments/:environmentId/pending-submissions", {
      params: { environmentId: EnvironmentId },
      success: PendingCounts,
      error: EnvironmentNotFound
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
      // JSON either way from the script: text/plain lets it post cross-origin without a preflight.
      // A plain HTML <form> posts form-encoded and is answered with a 303 redirect instead: to the
      // Form's redirect URL, or else the Referer, with SUBMIT_MARKER in the query string.
      payload: [
        SubmitPayload,
        SubmitPayload.pipe(HttpApiSchema.asJson({ contentType: "text/plain" })),
        SubmitFormPost.pipe(HttpApiSchema.asFormUrlEncoded())
      ],
      success: Schema.Struct({ id: SubmissionId }),
      error: [UnknownKey, OriginNotAllowed, TooManySubmissions, FormNotFound, SubmissionInvalid]
    }),
    /**
     * A public Form's visible Submissions in the key's Environment, newest first. Any site may
     * read it. Other query parameters filter by equality on public non-JSON fields, such as
     * `?post_id=abc`. A private Form answers FormNotFound, like a missing one.
     */
    HttpApiEndpoint.get("read", "/api/forms/:key/:formName/submissions", {
      params: { key: Schema.String, formName: Schema.String },
      query: {
        _cursor: Schema.optional(Schema.String),
        _limit: Schema.optional(
          Schema.FiniteFromString.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: PUBLIC_PAGE_SIZE.max }))
        )
      },
      success: PublicSubmissionList,
      error: [UnknownKey, FormNotFound, SubmissionFilterInvalid]
    })
  )
  .annotateMerge(OpenApi.annotations({ title: "Submit" })) {}
