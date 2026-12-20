// Forms: a Project's declared sets of fields, which every Member of the Project reads and only
// owners create and change. Submissions to them live in submissions.ts.
import { PgClient } from "@effect/sql-pg"
import {
  type FieldChanges,
  type FieldType,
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

/**
 * A field's max length after a change: what the owner gave, else the current one while the type
 * stays, else the new type's default (null for types without one).
 */
const nextMaxLength = (field: FormField, type: FieldType, given: number | undefined): Effect.Effect<number | null, FormInvalid> => {
  if (!hasMaxLength(type)) {
    return given === undefined
      ? Effect.succeed(null)
      : Effect.fail(new FormInvalid({ field: field.name, message: `A ${type} field has no max length setting` }))
  }
  const { ceiling, default: fallback } = MAX_LENGTH[type]
  const maxLength = given ?? (type === field.type && field.maxLength !== null ? field.maxLength : fallback)
  return maxLength > ceiling
    ? Effect.fail(new FormInvalid({ field: field.name, message: `A ${type} field's max length is at most ${ceiling}` }))
    : Effect.succeed(maxLength)
}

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
  readonly byName: (project: ProjectId, name: string) => Effect.Effect<Form, FormNotFound>
  /** A Project's Forms ordered by URL name, private ones included, without an access check (the caller has made one). */
  readonly byProject: (project: ProjectId) => Effect.Effect<Array<Form>>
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

      const byName = (project: ProjectId, name: string) =>
        select(sql`project_id = ${project} AND name = ${name}`).pipe(
          Effect.flatMap(([form]) => form ? Effect.succeed(form) : Effect.fail(new FormNotFound({ name })))
        )

      const create = Effect.fn("Forms.create")(function*(member: MemberId, project: ProjectId, input: NewForm) {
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
      })

      const update = Effect.fn("Forms.update")(function*(member: MemberId, project: ProjectId, name: string, changes: FormChanges) {
        yield* projects.ownProject(member, project)
        const form = yield* byName(project, name)
        if (changes.name !== undefined && changes.name !== form.name) {
          return yield* new FormInvalid({ field: null, message: "A Form's URL name can't change: sites send to it" })
        }
        const set = {
          ...(changes.label === undefined ? {} : { label: changes.label }),
          ...(changes.visibility === undefined ? {} : { visibility: changes.visibility }),
          ...(changes.moderation === undefined ? {} : { moderation: changes.moderation }),
          ...(changes.redirectUrl === undefined ? {} : { redirectUrl: changes.redirectUrl })
        }
        if (Object.keys(set).length > 0) yield* sql`UPDATE form SET ${sql.update(set)} WHERE id = ${form.id}`.pipe(Effect.orDie)
        return yield* byName(project, name)
      })

      const remove = Effect.fn("Forms.delete")(function*(member: MemberId, project: ProjectId, name: string) {
        yield* projects.ownProject(member, project)
        const form = yield* byName(project, name)
        // Its Submissions go with it (ON DELETE CASCADE).
        yield* sql`DELETE FROM form WHERE id = ${form.id}`.pipe(Effect.orDie)
      })

      /** An owner's change to a Form's fields: `change` gives the new list from the Form as stored. */
      const changeFields = (
        member: MemberId,
        project: ProjectId,
        name: string,
        change: (form: Form) => Effect.Effect<ReadonlyArray<FormField>, FormInvalid>
      ) =>
        Effect.gen(function*() {
          yield* projects.ownProject(member, project)
          // One change at a time per Form, so two owners' changes don't overwrite each other.
          yield* sql`SELECT id FROM form WHERE project_id = ${project} AND name = ${name} FOR UPDATE`.pipe(Effect.orDie)
          const form = yield* byName(project, name)
          const fields = yield* change(form)
          yield* sql`UPDATE form SET fields = ${sql.json(fields)} WHERE id = ${form.id}`.pipe(Effect.orDie)
          return yield* byName(project, name)
        }).pipe(sql.withTransaction, Effect.catchTag("SqlError", (error) => Effect.die(error)))

      /** The Form's fields with the one named `name` replaced by `field`. */
      const replaceField = (form: Form, name: string, field: FormField) =>
        form.fields.map((existing) => existing.name === name ? field : existing)

      const addField = Effect.fn("Forms.addField")(function*(member: MemberId, project: ProjectId, name: string, field: NewFormField) {
        return yield* changeFields(member, project, name, (form) =>
          Effect.gen(function*() {
            if (form.fields.some((existing) => existing.name === field.name)) {
              return yield* new FormInvalid({ field: field.name, message: `The Form already has or had a field "${field.name}"` })
            }
            return [...form.fields, ...yield* checkFields([field])]
          }))
      })

      const removeField = Effect.fn("Forms.removeField")(function*(member: MemberId, project: ProjectId, name: string, fieldName: string) {
        return yield* changeFields(member, project, name, (form) =>
          currentField(form, fieldName).pipe(Effect.map((field) => replaceField(form, fieldName, { ...field, removed: true }))))
      })

      const updateField = Effect.fn("Forms.updateField")(function*(
        member: MemberId,
        project: ProjectId,
        name: string,
        fieldName: string,
        changes: FieldChanges
      ) {
        return yield* changeFields(member, project, name, (form) =>
          Effect.gen(function*() {
            const current = yield* currentField(form, fieldName)
            const newName = changes.name ?? current.name
            if (newName !== current.name && form.fields.some((field) => field.name === newName)) {
              return yield* new FormInvalid({ field: fieldName, message: `The Form already has or had a field "${newName}"` })
            }
            const type = changes.type ?? current.type
            const maxLength = yield* nextMaxLength(current, type, changes.maxLength)
            if (newName !== current.name) {
              // The values move with the field, in every Environment, so its history follows it.
              yield* sql`
                UPDATE submission
                SET "values" = ("values" - ${current.name}) || jsonb_build_object(${newName}::text, "values" -> ${current.name})
                WHERE form_id = ${form.id} AND "values" ? ${current.name}`.pipe(Effect.orDie)
            }
            return replaceField(form, fieldName, {
              ...current,
              name: newName,
              type,
              maxLength,
              required: changes.required ?? current.required,
              private: changes.private ?? current.private
            })
          }))
      })

      return Forms.of({
        create,
        list: (member, project) => projects.get(member, project).pipe(Effect.andThen(select(sql`project_id = ${project}`))),
        byProject: (project) => select(sql`project_id = ${project}`),
        get: (member, project, name) => projects.get(member, project).pipe(Effect.andThen(byName(project, name))),
        update,
        delete: remove,
        addField,
        removeField,
        updateField,
        byName
      })
    })
  )
}
