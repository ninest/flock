// Forms: a Project's declared sets of fields, which every Member of the Project reads and only
// owners create and change. Submissions to them live in submissions.ts.
import { PgClient } from "@effect/sql-pg"
import {
  type FieldChanges,
  type Form,
  type FormChanges,
  type FormField,
  type FormVisibility,
  type Moderation,
  FormId,
  FormInvalid,
  FormNameTaken,
  FormNotFound,
  hasMaxLength,
  MAX_LENGTH,
  type MemberId,
  type NewForm,
  type NewFormField,
  type ProjectId,
  type ProjectNotFound,
  type ProjectOwnerRequired
} from "@flock/shared"
import { Context, DateTime, Effect, Layer } from "effect"
import type { Fragment } from "effect/sql/Statement"
import { makeId } from "./keys.ts"
import { Projects } from "./projects.ts"

interface Row {
  readonly id: string
  readonly name: string
  readonly label: string
  readonly visibility: FormVisibility
  readonly moderation: Moderation
  /** Fields stored before Private fields or removing fields existed lack `private` and `removed`. */
  readonly fields: ReadonlyArray<Omit<FormField, "private" | "removed"> & { readonly private?: boolean; readonly removed?: boolean }>
  readonly redirectUrl: string | null
  readonly createdAt: Date
}

const toForm = (row: Row): Form => ({
  id: FormId.make(row.id),
  name: row.name,
  label: row.label,
  visibility: row.visibility,
  moderation: row.moderation,
  fields: row.fields.map((field) => ({ ...field, private: field.private ?? false, removed: field.removed ?? false })),
  redirectUrl: row.redirectUrl,
  createdAt: DateTime.makeUnsafe(row.createdAt)
})

/** The declared fields as stored: defaults filled in, after checking the rules the schema can't. */
const checkFields = (fields: NewForm["fields"]): Effect.Effect<Array<FormField>, FormInvalid> =>
  Effect.gen(function*() {
    const seen = new Set<string>()
    const checked: Array<FormField> = []
    for (const field of fields) {
      if (seen.has(field.name)) return yield* new FormInvalid({ field: field.name, message: `Two fields are named "${field.name}"` })
      seen.add(field.name)
      let maxLength: number | null = null
      if (hasMaxLength(field.type)) {
        const { ceiling, default: fallback } = MAX_LENGTH[field.type]
        maxLength = field.maxLength ?? fallback
        if (maxLength > ceiling) {
          return yield* new FormInvalid({ field: field.name, message: `A ${field.type} field's max length is at most ${ceiling}` })
        }
      } else if (field.maxLength !== undefined) {
        return yield* new FormInvalid({ field: field.name, message: `A ${field.type} field has no max length setting` })
      }
      checked.push({ name: field.name, type: field.type, required: field.required ?? false, maxLength, private: field.private ?? false, removed: false })
    }
    return checked
  })

/** A field the Form has and hasn't removed. */
const currentField = (form: Form, name: string): Effect.Effect<FormField, FormInvalid> => {
  const field = form.fields.find((field) => field.name === name)
  if (field === undefined) return Effect.fail(new FormInvalid({ field: name, message: `The Form has no field "${name}"` }))
  if (field.removed) return Effect.fail(new FormInvalid({ field: name, message: `The field "${name}" was removed` }))
  return Effect.succeed(field)
}

export class Forms extends Context.Service<Forms, {
  readonly create: (
    member: MemberId,
    project: ProjectId,
    form: NewForm
  ) => Effect.Effect<Form, ProjectNotFound | ProjectOwnerRequired | FormNameTaken | FormInvalid>
  /** All of a Project's Forms, by URL name. Any Member of the Project may look. */
  readonly list: (member: MemberId, project: ProjectId) => Effect.Effect<Array<Form>, ProjectNotFound>
  readonly get: (member: MemberId, project: ProjectId, name: string) => Effect.Effect<Form, ProjectNotFound | FormNotFound>
  /** Changes what is given, leaving the rest as it is. Owners only. */
  readonly update: (
    member: MemberId,
    project: ProjectId,
    name: string,
    changes: FormChanges
  ) => Effect.Effect<Form, ProjectNotFound | ProjectOwnerRequired | FormNotFound | FormInvalid>
  /** Deletes the Form and its Submissions in every Environment. Owners only. */
  readonly delete: (
    member: MemberId,
    project: ProjectId,
    name: string
  ) => Effect.Effect<void, ProjectNotFound | ProjectOwnerRequired | FormNotFound>
  /** Adds a field after the others. Owners only. */
  readonly addField: (
    member: MemberId,
    project: ProjectId,
    name: string,
    field: NewFormField
  ) => Effect.Effect<Form, ProjectNotFound | ProjectOwnerRequired | FormNotFound | FormInvalid>
  /** Marks a field removed: its values stay. Owners only. */
  readonly removeField: (
    member: MemberId,
    project: ProjectId,
    name: string,
    field: string
  ) => Effect.Effect<Form, ProjectNotFound | ProjectOwnerRequired | FormNotFound | FormInvalid>
  /** Owners only. */
  readonly updateField: (
    member: MemberId,
    project: ProjectId,
    name: string,
    field: string,
    changes: FieldChanges
  ) => Effect.Effect<Form, ProjectNotFound | ProjectOwnerRequired | FormNotFound | FormInvalid>
  /** A Project's Form by URL name, without an access check (the caller has made one). */
  readonly byName: (project: ProjectId | string, name: string) => Effect.Effect<Form, FormNotFound>
}>()("flock/Forms") {
  static readonly layer = Layer.effect(
    Forms,
    Effect.gen(function*() {
      const sql = yield* PgClient.PgClient
      const projects = yield* Projects

      const select = (where: Fragment) =>
        sql<Row>`SELECT id, name, label, visibility, moderation, fields, redirect_url, created_at FROM form WHERE ${where} ORDER BY name`.pipe(
          Effect.map((rows) => rows.map(toForm)),
          Effect.orDie
        )

      const byName = (project: ProjectId | string, name: string) =>
        select(sql`project_id = ${project} AND name = ${name}`).pipe(
          Effect.flatMap(([form]) => form ? Effect.succeed(form) : Effect.fail(new FormNotFound({ name })))
        )

      return Forms.of({
        create: (member, project, input) =>
          Effect.gen(function*() {
            yield* projects.ownProject(member, project)
            const fields = yield* checkFields(input.fields)
            const now = yield* DateTime.now
            const inserted = yield* sql`
              INSERT INTO form ${
              sql.insert({
                id: makeId("form"),
                projectId: project,
                name: input.name,
                label: input.label,
                visibility: input.visibility ?? "private",
                moderation: input.moderation ?? "hold",
                fields: sql.json(fields),
                createdAt: DateTime.toDateUtc(now)
              })
            }
              ON CONFLICT (project_id, name) DO NOTHING RETURNING id`.pipe(Effect.orDie)
            if (inserted.length === 0) return yield* new FormNameTaken({ name: input.name })
            return yield* byName(project, input.name).pipe(Effect.orDie)
          }),

        list: (member, project) => projects.get(member, project).pipe(Effect.andThen(select(sql`project_id = ${project}`))),

        get: (member, project, name) => projects.get(member, project).pipe(Effect.andThen(byName(project, name))),

        update: (member, project, name, changes) =>
          Effect.gen(function*() {
            yield* projects.ownProject(member, project)
            const form = yield* byName(project, name)
            if (changes.name !== undefined && changes.name !== form.name) {
              return yield* new FormInvalid({ field: null, message: "A Form's URL name can't change: sites send to it" })
            }
            if (changes.label !== undefined) {
              yield* sql`UPDATE form SET label = ${changes.label} WHERE id = ${form.id}`.pipe(Effect.orDie)
            }
            if (changes.visibility !== undefined) {
              yield* sql`UPDATE form SET visibility = ${changes.visibility} WHERE id = ${form.id}`.pipe(Effect.orDie)
            }
            if (changes.moderation !== undefined) {
              yield* sql`UPDATE form SET moderation = ${changes.moderation} WHERE id = ${form.id}`.pipe(Effect.orDie)
            }
            if (changes.redirectUrl !== undefined) {
              yield* sql`UPDATE form SET redirect_url = ${changes.redirectUrl} WHERE id = ${form.id}`.pipe(Effect.orDie)
            }
            return yield* byName(project, name)
          }),

        delete: (member, project, name) =>
          Effect.gen(function*() {
            yield* projects.ownProject(member, project)
            const form = yield* byName(project, name)
            // Its Submissions go with it (ON DELETE CASCADE).
            yield* sql`DELETE FROM form WHERE id = ${form.id}`.pipe(Effect.orDie)
          }),

        addField: (member, project, name, field) =>
          Effect.gen(function*() {
            yield* projects.ownProject(member, project)
            const form = yield* byName(project, name)
            if (form.fields.some((existing) => existing.name === field.name)) {
              return yield* new FormInvalid({ field: field.name, message: `The Form already has or had a field "${field.name}"` })
            }
            const fields = [...form.fields, ...yield* checkFields([field])]
            yield* sql`UPDATE form SET fields = ${sql.json(fields)} WHERE id = ${form.id}`.pipe(Effect.orDie)
            return yield* byName(project, name)
          }),

        removeField: (member, project, name, fieldName) =>
          Effect.gen(function*() {
            yield* projects.ownProject(member, project)
            const form = yield* byName(project, name)
            yield* currentField(form, fieldName)
            const fields = form.fields.map((field) => field.name === fieldName ? { ...field, removed: true } : field)
            yield* sql`UPDATE form SET fields = ${sql.json(fields)} WHERE id = ${form.id}`.pipe(Effect.orDie)
            return yield* byName(project, name)
          }),

        updateField: (member, project, name, fieldName, changes) =>
          Effect.gen(function*() {
            yield* projects.ownProject(member, project)
            const form = yield* byName(project, name)
            const current = yield* currentField(form, fieldName)
            if (changes.type !== undefined && changes.type !== current.type) {
              return yield* new FormInvalid({
                field: fieldName,
                message: `A field's type can't change: remove "${fieldName}" and add a new field instead`
              })
            }
            const changed: FormField = {
              ...current,
              required: changes.required ?? current.required,
              private: changes.private ?? current.private
            }
            const fields = form.fields.map((field) => field.name === fieldName ? changed : field)
            yield* sql`UPDATE form SET fields = ${sql.json(fields)} WHERE id = ${form.id}`.pipe(Effect.orDie)
            return yield* byName(project, name)
          }),

        byName
      })
    })
  )
}
