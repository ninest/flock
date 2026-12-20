// The Forms tab: a Project's Forms, a new Form with its fields (owners), and one Form's page with
// tabs for its Submissions in the selected Environment (newest first, ADR 0006), its fields and its
// settings. Owners change every part of a field; Submissions keep the values they were sent with
// (ADR 0010). Owners delete Submissions of any Form. Public Forms also have Moderation: the list
// and the tab show how many Submissions await approval, and owners approve, hide and unhide them.
import {
  currentFields,
  type Environment,
  type FieldChanges,
  type FieldType,
  fitsType,
  type Form,
  type FormChanges,
  type FormField,
  hasMaxLength,
  type ModerationAction,
  MAX_LENGTH,
  type NewFormField,
  type ProjectId,
  type Submission,
  type SubmissionStatus
} from "@flock/shared"
import { Link, useNavigate } from "@tanstack/react-router"
import { DateTime } from "effect"
import { type FormEvent, useEffect, useState } from "react"
import { request } from "./api.ts"
import { countryName, formatCount } from "./format.ts"
import { type FormTab, type ProjectSearch, sharedSearch } from "./project-search.ts"
import { formatStart } from "./sessions.tsx"
import { copy } from "./setup-prompt.tsx"
import { Dropdown, Notice, pending, Rows, useAction, useNow, wide } from "./ui.tsx"
import { usePoll } from "./use-poll.ts"

const FIELD_TYPES: ReadonlyArray<{ value: FieldType; label: string }> = [
  { value: "text", label: "Text" },
  { value: "long_text", label: "Long text" },
  { value: "email", label: "Email" },
  { value: "url", label: "URL" },
  { value: "number", label: "Number" },
  { value: "checkbox", label: "Checkbox" },
  { value: "json", label: "JSON" }
]

const typeLabel = (type: FieldType) => FIELD_TYPES.find((t) => t.value === type)?.label ?? type

const NAME_PATTERN = "[a-z0-9\\-][a-z0-9_\\-]{0,63}"
const NAME_HINT = "Lowercase letters, digits, - and _, not starting with _"

export const Forms = ({ projectId, environment, search, timeZone, isOwner }: {
  projectId: ProjectId
  environment: Environment
  search: ProjectSearch
  timeZone: string
  isOwner: boolean
}) => {
  const { data: forms, error, reload } = usePoll(() => request((api) => api.forms.list({ params: { projectId } })), [projectId])
  const { data: pendingCounts } = usePoll(
    () => request((api) => api.forms.pending({ params: { environmentId: environment.id } })),
    [environment.id],
    30_000
  )
  const { data: submissionCounts } = usePoll(
    () => request((api) => api.forms.submissionCounts({ params: { environmentId: environment.id } })),
    [environment.id],
    30_000
  )
  const [creating, setCreating] = useState(false)
  const open = search.form === undefined ? undefined : forms?.find((f) => f.name === search.form)
  const back = sharedSearch(search)
  if (search.form !== undefined) {
    return (
      <div className="page">
        <p><Link to="/projects/$projectId" params={{ projectId }} search={{ ...back, tab: "forms" }}>← Forms</Link></p>
        {open ? <FormPage projectId={projectId} form={open} environment={environment} timeZone={timeZone} back={back} tab={search.formTab} isOwner={isOwner} onChanged={reload} /> : forms ? <Notice alert>No Form named {search.form}.</Notice> : pending(error, "the Form")}
      </div>
    )
  }
  return (
    <div className="page">
      <div className="section-head">
        <h1>Forms</h1>
        {isOwner && !creating && <button type="button" className="btn" onClick={() => setCreating(true)}>New Form</button>}
      </div>
      {creating && <NewFormEditor projectId={projectId} onDone={() => { setCreating(false); reload() }} />}
      {!forms ? pending(error, "Forms") : forms.length === 0 ? (
        <Notice>No Forms yet. A Form collects data your sites send, such as subscribers or feedback.</Notice>
      ) : (
        <Rows variant="end" testId="forms" columns={[{ label: "Form" }, { label: "URL name", width: 200 }, { label: "Fields", width: 64, wide: true }, { label: "Submissions", width: 96 }, { label: "Pending", width: 72 }]}>
          {forms.map((form) => (
            <Link key={form.id} role="row" className="row" to="/projects/$projectId" params={{ projectId }} search={{ ...back, tab: "forms", form: form.name }}>
              <span style={{ fontWeight: 500 }}>{form.label}</span>
              <span style={{ fontFamily: "var(--mono)" }}>{form.name}</span>
              <span {...wide}>{formatCount(currentFields(form.fields).length)}</span>
              <span data-testid="form-submissions" title={`Submissions in ${environment.name}`}>
                {submissionCounts?.[form.name] === undefined ? "–" : formatCount(submissionCounts[form.name]!)}
              </span>
              <span>
                {(pendingCounts?.[form.name] ?? 0) > 0
                  ? <span className="pending-count" data-testid="form-pending" title="Submissions awaiting approval">{formatCount(pendingCounts![form.name]!)}</span>
                  : "–"}
              </span>
            </Link>
          ))}
        </Rows>
      )}
    </div>
  )
}

interface DraftField {
  readonly key: number
  readonly name: string
  readonly type: FieldType
  readonly required: boolean
  readonly private: boolean
  /** Empty: the type's default. */
  readonly maxLength: string
}

let nextKey = 0
const blankField = (): DraftField => ({ key: nextKey++, name: "", type: "text", required: false, private: false, maxLength: "" })

const toNewField = (draft: DraftField): NewFormField => ({
  name: draft.name.trim(),
  type: draft.type,
  required: draft.required,
  ...(draft.private ? { private: true } : {}),
  ...(hasMaxLength(draft.type) && draft.maxLength !== "" ? { maxLength: Number(draft.maxLength) } : {})
})

/** A new Form: its URL name (fixed once created), label and fields. */
const NewFormEditor = ({ projectId, onDone }: { projectId: ProjectId; onDone: () => void }) => {
  const action = useAction()
  const [fields, setFields] = useState<ReadonlyArray<DraftField>>([blankField()])
  const change = (key: number, patch: Partial<DraftField>) => setFields((all) => all.map((f) => f.key === key ? { ...f, ...patch } : f))
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    const payload = {
      name: String(data.get("name")).trim(),
      label: String(data.get("label")).trim(),
      fields: fields.filter((f) => f.name.trim() !== "").map(toNewField)
    }
    void action.run(async () => {
      await request((api) => api.forms.create({ params: { projectId }, payload }))
      onDone()
    })
  }
  return (
    <section className="settings-section">
      <form onSubmit={submit} className="form" style={{ maxWidth: "none" }}>
        <h2>New Form</h2>
        <label className="field">
          Label
          <input name="label" required maxLength={100} placeholder="Subscribers" autoFocus />
        </label>
        <label className="field">
          URL name (sites send to it; it can't change later)
          <input name="name" required pattern={NAME_PATTERN} title={NAME_HINT} placeholder="subscribers" style={{ fontFamily: "var(--mono)" }} />
        </label>
        <div className="field" style={{ color: "var(--muted)", fontSize: 14 }}>Fields</div>
        {fields.map((f) => (
          <div key={f.key} className="inline-form" data-testid="form-field">
            <input aria-label="Field name" placeholder="email" value={f.name} pattern={NAME_PATTERN} title={NAME_HINT} onChange={(e) => change(f.key, { name: e.target.value })} style={{ fontFamily: "var(--mono)" }} />
            <select aria-label="Field type" value={f.type} onChange={(e) => change(f.key, { type: e.target.value as FieldType, maxLength: "" })}>
              {FIELD_TYPES.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
            </select>
            <label><input type="checkbox" checked={f.required} onChange={(e) => change(f.key, { required: e.target.checked })} /> Required</label>
            {hasMaxLength(f.type) && (
              <input
                aria-label="Max length"
                type="number"
                min={1}
                max={MAX_LENGTH[f.type].ceiling}
                placeholder={`Max ${MAX_LENGTH[f.type].default}`}
                value={f.maxLength}
                onChange={(e) => change(f.key, { maxLength: e.target.value })}
                style={{ width: 110 }}
              />
            )}
            <button type="button" className="link" onClick={() => setFields((all) => all.filter((x) => x.key !== f.key))}>Remove</button>
          </div>
        ))}
        <div><button type="button" className="link" onClick={() => setFields((all) => [...all, blankField()])}>Add field</button></div>
        {action.alert}
        <div className="actions">
          <button type="submit" className="btn" disabled={action.busy}>Create Form</button>
          <button type="button" className="link" onClick={onDone}>Cancel</button>
        </div>
      </form>
    </section>
  )
}

/** One Form, with a tab each for its Submissions in the selected Environment, its fields and its settings. */
const FormPage = ({ projectId, form, environment, timeZone, back, tab, isOwner, onChanged }: {
  projectId: ProjectId
  form: Form
  environment: Environment
  timeZone: string
  back: ProjectSearch
  tab: FormTab | undefined
  isOwner: boolean
  onChanged: () => void
}) => {
  const action = useAction()
  const formName = form.name
  const navigate = useNavigate()
  const rename = () => {
    const label = window.prompt("Form label (its URL name stays the same)", form.label)?.trim()
    if (label === undefined || label === "" || label === form.label) return
    void action.run(async () => {
      await request((api) => api.forms.update({ params: { projectId, formName }, payload: { label } }))
      onChanged()
    })
  }
  const deleteForm = () => {
    if (!window.confirm(`Delete the Form "${form.label}" and all its Submissions in every Environment? This can't be undone.`)) return
    void action.run(async () => {
      await request((api) => api.forms.delete({ params: { projectId, formName } }))
      onChanged()
      await navigate({ to: "/projects/$projectId", params: { projectId }, search: { ...back, tab: "forms" } })
    })
  }
  const here = { ...back, tab: "forms" as const, form: form.name }
  const tabLink = (to: FormTab | undefined, label: string) => (
    <Link to="/projects/$projectId" params={{ projectId }} activeOptions={{ exact: true }} search={to === undefined ? here : { ...here, formTab: to }} aria-current={tab === to ? "page" : undefined}>
      {label}
    </Link>
  )
  return (
    <>
      <div className="section-head" style={{ flexWrap: "wrap" }}>
        <h1>{form.label}</h1>
        {isOwner && (
          <div className="actions" style={{ alignItems: "center", justifyContent: "flex-end" }}>
            <CopyGuideLink projectId={projectId} />
            <Dropdown label="More" end ariaLabel="More Form actions" testId="form-menu">
              <button type="button" role="menuitem" className="menu-item" disabled={action.busy} onClick={rename}>Rename</button>
              <button type="button" role="menuitem" className="menu-item" disabled={action.busy} onClick={deleteForm} style={{ color: "var(--bad)" }}>Delete Form</button>
            </Dropdown>
          </div>
        )}
      </div>
      <p className="dim">
        Sites send to <code>{form.name}</code>. {form.visibility === "public" ? "Public: anyone reads its visible Submissions." : "Private: only Members read its Submissions."}
      </p>
      {environment.allowedOrigins.length === 0 && (
        <p role="status" className="warning">
          The <code>{environment.name}</code> Environment has no allowed origins, so this Form accepts no Submissions there.{" "}
          Add your website's origin in <Link to="/projects/$projectId/settings" params={{ projectId }} search={environment.name === "production" ? {} : { env: environment.name }}>Project settings</Link>.
        </p>
      )}
      {action.alert}
      <nav className="subtabs" aria-label="Form">
        {tabLink(undefined, "Submissions")}
        {tabLink("fields", "Fields")}
        {tabLink("settings", "Settings")}
      </nav>
      {tab === "fields"
        ? <Fields projectId={projectId} form={form} isOwner={isOwner} onChanged={onChanged} />
        : tab === "settings"
        ? <Settings projectId={projectId} form={form} environment={environment} isOwner={isOwner} onChanged={onChanged} />
        : <SubmissionRows key={`${environment.id}-${form.name}`} projectId={projectId} form={form} environment={environment} timeZone={timeZone} back={back} isOwner={isOwner} />}
    </>
  )
}

const expiry = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" })

/**
 * Copies the Project's Guide link (ADR 0007), which lists every Form with its fields and
 * ready-made snippets, for a coding agent to follow. Owners only: viewers can't read the guide.
 */
const CopyGuideLink = ({ projectId }: { projectId: ProjectId }) => {
  const action = useAction()
  const [copied, setCopied] = useState<{ url: string; expiresAt: string; ok: boolean }>()
  const run = () =>
    void action.run(async () => {
      const link = await request((api) => api.guideLinks.getOrCreate({ params: { projectId } }))
      const ok = await copy(link.url)
      setCopied({ url: link.url, expiresAt: expiry.format(DateTime.toDate(link.expiresAt)), ok })
    })
  return (
    <>
      {copied && (
        <span className="dim" role="status" title={copied.ok ? copied.url : undefined}>
          {copied.ok ? `Copied, expires ${copied.expiresAt}` : <>Couldn't copy: <code style={{ userSelect: "all" }}>{copied.url}</code></>}
        </span>
      )}
      <button type="button" className="btn" disabled={action.busy} onClick={run} title="The Project guide tells a coding agent how to send to this Form">
        Copy guide link
      </button>
      {action.alert}
    </>
  )
}

/** The Form's current fields, each editable in place by owners, then the removed ones. */
const Fields = ({ projectId, form, isOwner, onChanged }: { projectId: ProjectId; form: Form; isOwner: boolean; onChanged: () => void }) => {
  const action = useAction()
  const [editing, setEditing] = useState<string>()
  const formName = form.name
  const current = currentFields(form.fields)
  const removed = form.fields.filter((f) => f.removed)
  const removeField = (fieldName: string) => {
    if (!window.confirm(`Remove the field "${fieldName}"? New Submissions can't have it, but the values already sent stay visible in Submissions.`)) return
    void action.run(async () => {
      await request((api) => api.forms.removeField({ params: { projectId, formName, fieldName } }))
      onChanged()
    })
  }
  const save = (field: FormField, draft: DraftField) => {
    const changes = fieldChanges(field, draft)
    if (Object.keys(changes).length === 0) return setEditing(undefined)
    const warnings = [
      changes.name !== undefined && `Its values move to "${changes.name}", and your sites must send "${changes.name}" from now on.`,
      changes.type !== undefined && `Submissions already kept keep their values as they were sent; only new ones must be ${typeLabel(changes.type).toLowerCase()}.`
    ].filter((w) => w !== false)
    if (warnings.length > 0 && !window.confirm(`Change the field "${field.name}"?\n\n${warnings.join("\n\n")}`)) return
    void action.run(async () => {
      await request((api) => api.forms.updateField({ params: { projectId, formName, fieldName: field.name }, payload: changes }))
      setEditing(undefined)
      onChanged()
    })
  }
  const showPrivate = form.visibility === "public"
  return (
    <>
      {action.alert}
      <Rows
        testId="form-fields"
        columns={[
          { label: "Field" },
          { label: "Type", width: 100 },
          { label: "Required", width: 80 },
          ...(showPrivate ? [{ label: "Private", width: 72 }] : []),
          { label: "Max length", width: 96, wide: true },
          ...(isOwner ? [{ label: "", width: 120 }] : [])
        ]}
      >
        {current.length === 0 && <Notice>No fields. Add one below.</Notice>}
        {current.map((f) =>
          editing === f.name
            ? (
              <FieldEditor
                key={f.name}
                initial={toDraft(f)}
                showPrivate={showPrivate}
                busy={action.busy}
                submitLabel="Save"
                onSave={(draft) => save(f, draft)}
                onCancel={() => setEditing(undefined)}
              />
            )
            : (
              <div key={f.name} role="row" className="row" data-testid="form-field-row">
                <span style={{ fontFamily: "var(--mono)" }}>{f.name}</span>
                <span>{typeLabel(f.type)}</span>
                <span>{f.required ? "Yes" : "No"}</span>
                {showPrivate && <span title="A Private field's values are never shown by the read API">{f.private ? "Yes" : "No"}</span>}
                <span {...wide}>{f.maxLength === null ? "–" : formatCount(f.maxLength)}</span>
                {isOwner && (
                  <span className="actions" style={{ justifyContent: "flex-end", flexWrap: "nowrap" }}>
                    <button type="button" className="link" disabled={action.busy} onClick={() => setEditing(f.name)}>Edit</button>
                    <button type="button" className="link" disabled={action.busy} onClick={() => removeField(f.name)}>Remove</button>
                  </span>
                )}
              </div>
            )
        )}
      </Rows>
      {isOwner && <AddField projectId={projectId} form={form} showPrivate={showPrivate} onAdded={onChanged} />}
      {removed.length > 0 && (
        <>
          <h2 style={{ marginTop: 32 }}>Removed fields</h2>
          <p className="dim" style={{ marginBottom: 12 }}>New Submissions can't send these. Values sent before they were removed are kept, and their names can't be used again.</p>
          <Rows columns={[{ label: "Field" }, { label: "Type", width: 100 }]}>
            {removed.map((f) => (
              <div key={f.name} role="row" className="row" style={{ color: "var(--muted)" }}>
                <span style={{ fontFamily: "var(--mono)" }}>{f.name}</span>
                <span>{typeLabel(f.type)}</span>
              </div>
            ))}
          </Rows>
        </>
      )}
    </>
  )
}

const toDraft = (field: FormField): DraftField => ({
  key: nextKey++,
  name: field.name,
  type: field.type,
  required: field.required,
  private: field.private,
  maxLength: field.maxLength === null ? "" : String(field.maxLength)
})

/** What changed between a field and its edited draft. An emptied max length takes the type's default. */
const fieldChanges = (field: FormField, draft: DraftField): FieldChanges => {
  const name = draft.name.trim()
  const maxLength = hasMaxLength(draft.type)
    ? draft.maxLength === "" ? MAX_LENGTH[draft.type].default : Number(draft.maxLength)
    : null
  return {
    ...(name === field.name ? {} : { name }),
    ...(draft.type === field.type ? {} : { type: draft.type }),
    ...(draft.required === field.required ? {} : { required: draft.required }),
    ...(draft.private === field.private ? {} : { private: draft.private }),
    ...(maxLength === null || maxLength === field.maxLength ? {} : { maxLength })
  }
}

/** A field's name, type, required and Private settings and max length, as a row of inputs. */
const FieldEditor = ({ initial, showPrivate, busy, submitLabel, onSave, onCancel }: {
  initial: DraftField
  showPrivate: boolean
  busy: boolean
  submitLabel: string
  onSave: (draft: DraftField) => void
  onCancel?: () => void
}) => {
  const [draft, setDraft] = useState(initial)
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    onSave(draft)
  }
  return (
    <form onSubmit={submit} className="inline-form" data-testid="field-editor" style={{ padding: "10px 0", borderBottom: "1px solid var(--line)" }}>
      <input
        aria-label="Field name"
        placeholder="New field"
        required
        value={draft.name}
        pattern={NAME_PATTERN}
        title={NAME_HINT}
        autoFocus={onCancel !== undefined}
        onChange={(e) => setDraft({ ...draft, name: e.target.value })}
        style={{ fontFamily: "var(--mono)", width: 200 }}
      />
      <select aria-label="Field type" value={draft.type} onChange={(e) => setDraft({ ...draft, type: e.target.value as FieldType, maxLength: "" })}>
        {FIELD_TYPES.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
      </select>
      {hasMaxLength(draft.type) && (
        <input
          aria-label="Max length"
          type="number"
          min={1}
          max={MAX_LENGTH[draft.type].ceiling}
          placeholder={`Max ${MAX_LENGTH[draft.type].default}`}
          value={draft.maxLength}
          onChange={(e) => setDraft({ ...draft, maxLength: e.target.value })}
          style={{ width: 110 }}
        />
      )}
      <label><input type="checkbox" checked={draft.required} onChange={(e) => setDraft({ ...draft, required: e.target.checked })} /> Required</label>
      {showPrivate && (
        <label title="A Private field's values are never shown by the read API">
          <input type="checkbox" checked={draft.private} onChange={(e) => setDraft({ ...draft, private: e.target.checked })} /> Private
        </label>
      )}
      <button type="submit" className="btn" disabled={busy}>{submitLabel}</button>
      {onCancel && <button type="button" className="link" onClick={onCancel}>Cancel</button>}
    </form>
  )
}

/** A new field on an existing Form. Submissions sent before it simply lack it. */
const AddField = ({ projectId, form, showPrivate, onAdded }: { projectId: ProjectId; form: Form; showPrivate: boolean; onAdded: () => void }) => {
  const action = useAction()
  // A new key resets the editor after each field is added.
  const [blank, setBlank] = useState<DraftField>(blankField)
  const add = (draft: DraftField) =>
    void action.run(async () => {
      await request((api) => api.forms.addField({ params: { projectId, formName: form.name }, payload: toNewField(draft) }))
      setBlank(blankField())
      onAdded()
    })
  return (
    <>
      <FieldEditor key={blank.key} initial={blank} showPrivate={showPrivate} busy={action.busy} submitLabel="Add field" onSave={add} />
      {action.alert}
    </>
  )
}

/** Who reads the Form's Submissions, whether they're held for approval, and where plain HTML posts land. */
const Settings = ({ projectId, form, environment, isOwner, onChanged }: {
  projectId: ProjectId
  form: Form
  environment: Environment
  isOwner: boolean
  onChanged: () => void
}) => {
  const action = useAction()
  const formName = form.name
  const isPublic = form.visibility === "public"
  const update = (payload: FormChanges) =>
    void action.run(async () => {
      await request((api) => api.forms.update({ params: { projectId, formName }, payload }))
      onChanged()
    })
  return (
    <div className="form" style={{ maxWidth: 560 }}>
      <label className="field">
        Visibility
        <select value={form.visibility} disabled={!isOwner || action.busy} onChange={(e) => update({ visibility: e.target.value as Form["visibility"] })}>
          <option value="private">Private: only Members read Submissions</option>
          <option value="public">Public: anyone reads them through the read API</option>
        </select>
      </label>
      {isPublic && (
        <>
          <label className="field">
            Moderation
            <select value={form.moderation} disabled={!isOwner || action.busy} onChange={(e) => update({ moderation: e.target.value as Form["moderation"] })}>
              <option value="hold">Hold new Submissions until approved</option>
              <option value="show">Show new Submissions immediately</option>
            </select>
          </label>
          <p className="dim">
            Sites read visible Submissions, without Private fields, from{" "}
            <code style={{ overflowWrap: "anywhere" }}>GET {location.origin}/api/forms/{environment.key}/{form.name}/submissions</code>. Add <code>?field=value</code> to filter.
          </p>
        </>
      )}
      {action.alert}
      <RedirectSetting key={form.redirectUrl ?? ""} projectId={projectId} form={form} isOwner={isOwner} onChange={onChanged} />
    </div>
  )
}

/**
 * Where a plain HTML form lands after posting. The page gets `flock=success`, or `flock=error`
 * with `flock_code` and `flock_field`, in its query string.
 */
const RedirectSetting = ({ projectId, form, isOwner, onChange }: { projectId: ProjectId; form: Form; isOwner: boolean; onChange: () => void }) => {
  const action = useAction()
  const save = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const value = String(new FormData(event.currentTarget).get("redirectUrl")).trim()
    void action.run(async () => {
      await request((api) =>
        api.forms.update({ params: { projectId, formName: form.name }, payload: { redirectUrl: value === "" ? null : value } })
      )
      onChange()
    })
  }
  const hint = (
    <p className="dim">
      After a plain HTML post the visitor lands here, with <code>flock=success</code> or <code>flock=error&amp;flock_code=…&amp;flock_field=…</code> added to the URL.
    </p>
  )
  if (!isOwner) {
    return <><p>Redirects to: {form.redirectUrl ?? "the page the form is on"}</p>{hint}</>
  }
  return (
    <form onSubmit={save} className="form" style={{ maxWidth: "none" }}>
      <label className="field">
        Redirect URL (empty: back to the page the form is on)
        <input name="redirectUrl" type="url" defaultValue={form.redirectUrl ?? ""} placeholder="https://example.com/thanks" />
      </label>
      {hint}
      {action.alert}
      <div className="actions"><button type="submit" className="btn" disabled={action.busy}>Save</button></div>
    </form>
  )
}

const STATUS_LABEL: Record<SubmissionStatus, string> = { held: "Awaiting approval", visible: "Visible", hidden: "Hidden" }
const ACTION_LABEL: Record<ModerationAction, string> = { approve: "Approve", hide: "Hide", unhide: "Unhide", delete: "Delete" }

/** A Submission value as text: strings as they are, everything else as JSON. */
const showValue = (value: unknown) => value === undefined ? "" : typeof value === "string" ? value : JSON.stringify(value)

/**
 * Newest first. The first page refreshes every 30 seconds until "Show more" loads an older page;
 * from then on the list is a snapshot, so the pages line up.
 */
const SubmissionRows = ({ projectId, form, environment, timeZone, back, isOwner }: {
  projectId: ProjectId
  form: Form
  environment: Environment
  timeZone: string
  /** The search to keep on links out (the Environment and time range). */
  back: ProjectSearch
  isOwner: boolean
}) => {
  // Moderation only matters on public Forms; a private Form's list shows no statuses.
  const moderated = form.visibility === "public"
  const [status, setStatus] = useState<SubmissionStatus | undefined>(undefined)
  const shownStatus = moderated ? status : undefined
  // What's typed in the search box, and the search sent once typing pauses.
  const [typed, setTyped] = useState("")
  const [search, setSearch] = useState("")
  const load = (cursor?: string) =>
    request((api) =>
      api.forms.submissions({
        params: { environmentId: environment.id, formName: form.name },
        query: { cursor, status: shownStatus, search: search === "" ? undefined : search }
      })
    )
  const [older, setOlder] = useState<{ submissions: ReadonlyArray<Submission>; cursor: string | null | undefined }>({ submissions: [], cursor: undefined })
  const { data, error, reload } = usePoll(() => load(), [environment.id, form.name, shownStatus, search], 30_000, () => older.cursor === undefined)
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set())
  const action = useAction()
  const canModerate = moderated && isOwner
  // Owners delete Submissions of any Form; the other actions only matter on public ones.
  const canDelete = isOwner
  const bulkActions: ReadonlyArray<ModerationAction> = canModerate ? ["approve", "hide", "unhide", "delete"] : ["delete"]
  const hasRemoved = form.fields.some((f) => f.removed)
  const [showRemoved, setShowRemoved] = useState(false)
  const shownFields = form.fields.filter((f) => showRemoved || !f.removed)
  const moderate = (what: ModerationAction, ids: ReadonlyArray<string>) => {
    if (ids.length === 0) return
    if (what === "delete" && !window.confirm(`Delete ${ids.length === 1 ? "this Submission" : `${formatCount(ids.length)} Submissions`} for good? This can't be undone.`)) return
    void action.run(async () => {
      await request((api) => api.forms.moderate({ params: { environmentId: environment.id, formName: form.name }, payload: { action: what, ids } }))
      setSelected(new Set())
      setOlder({ submissions: [], cursor: undefined })
      reload()
    })
  }
  const filterBy = (next: SubmissionStatus | undefined) => {
    setStatus(next)
    setSelected(new Set())
    setOlder({ submissions: [], cursor: undefined })
  }
  useEffect(() => {
    const term = typed.trim()
    if (term === search) return
    const timer = setTimeout(() => {
      setSearch(term)
      setSelected(new Set())
      setOlder({ submissions: [], cursor: undefined })
    }, 300)
    return () => clearTimeout(timer)
  }, [typed, search])
  const toggle = (id: string, on: boolean) =>
    setSelected((all) => {
      const next = new Set(all)
      if (on) next.add(id)
      else next.delete(id)
      return next
    })
  const [loading, setLoading] = useState(false)
  const now = useNow()
  const cursor = older.cursor === undefined ? data?.nextCursor ?? null : older.cursor
  const submissions = [...(data?.submissions ?? []), ...older.submissions]
  const showMore = async () => {
    if (cursor === null) return
    setLoading(true)
    try {
      const page = await load(cursor)
      setOlder((o) => ({ submissions: [...o.submissions, ...page.submissions], cursor: page.nextCursor }))
    } finally {
      setLoading(false)
    }
  }
  const chosen = [...selected]
  const exportUrl = `/api/environments/${environment.id}/forms/${encodeURIComponent(form.name)}/submissions/export`
  return (
    <>
      <div className="inline-form">
        <input
          type="search"
          aria-label="Search Submissions"
          placeholder="Search values"
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
        />
        {moderated && (
          <select aria-label="Submission status" value={status ?? ""} onChange={(e) => filterBy(e.target.value === "" ? undefined : e.target.value as SubmissionStatus)}>
            <option value="">All statuses</option>
            <option value="held">Awaiting approval</option>
            <option value="visible">Visible</option>
            <option value="hidden">Hidden</option>
          </select>
        )}
        {hasRemoved && (
          <label className="dim">
            <input type="checkbox" checked={showRemoved} onChange={(e) => setShowRemoved(e.target.checked)} /> Show removed fields
          </label>
        )}
        <a href={exportUrl} download data-testid="export-submissions" className="link" style={{ marginLeft: "auto" }}>Export CSV</a>
      </div>
      {canDelete && chosen.length > 0 && (
        <div className="actions" data-testid="bulk-moderation" style={{ marginTop: 8 }}>
          <span>{formatCount(chosen.length)} selected:</span>
          {bulkActions.map((what) => (
            <button key={what} type="button" className="link" disabled={action.busy} onClick={() => moderate(what, chosen)}>{ACTION_LABEL[what]}</button>
          ))}
        </div>
      )}
      {action.alert}
      <Rows
        testId="submissions"
        columns={[
          { label: "Values" },
          ...(moderated ? [{ label: "Status", width: 132 }] : []),
          { label: "Received", width: 132 },
          { label: "Page", width: 260, wide: true },
          { label: "Country", width: 132, wide: true },
          { label: "Sender", width: 132, wide: true }
        ]}
      >
        {!data ? pending(error, "Submissions") : submissions.length === 0 ? (
          <Notice>{search !== "" ? `No Submissions in ${environment.name} match “${search}”.` : shownStatus === undefined ? `No Submissions in ${environment.name} yet.` : `No ${STATUS_LABEL[shownStatus].toLowerCase()} Submissions in ${environment.name}.`}</Notice>
        ) : submissions.map((s) => (
          <div key={s.id} role="row" className="row" style={{ alignItems: "start" }}>
            <div style={{ display: "flex", gap: 12, alignItems: "start" }}>
              {canDelete && (
                <input type="checkbox" aria-label="Select Submission" checked={selected.has(s.id)} onChange={(e) => toggle(s.id, e.target.checked)} style={{ marginTop: 2 }} />
              )}
              <dl className="submission-values">
                {shownFields.filter((f) => f.name in s.values).map((f) => {
                  const fits = fitsType(f.type, s.values[f.name])
                  return (
                    <div key={f.name}>
                      <dt title={f.removed ? "This field was removed" : undefined}>{f.name}{f.removed && " (removed)"}</dt>
                      <dd
                        className={fits ? undefined : "dim"}
                        title={fits ? undefined : `Sent before this field became ${typeLabel(f.type).toLowerCase()}, and kept as it was sent`}
                      >
                        {showValue(s.values[f.name])}
                      </dd>
                    </div>
                  )
                })}
              </dl>
            </div>
            {moderated && (
              <span style={{ display: "grid", justifyItems: "start" }}>
                <span className={s.status === "held" ? "pending-count" : undefined} data-testid="submission-status">{STATUS_LABEL[s.status]}</span>
                {canModerate && (
                  <span className="actions">
                    {s.status === "held" && <button type="button" className="link" disabled={action.busy} onClick={() => moderate("approve", [s.id])}>Approve</button>}
                    {s.status === "hidden"
                      ? <button type="button" className="link" disabled={action.busy} onClick={() => moderate("unhide", [s.id])}>Unhide</button>
                      : <button type="button" className="link" disabled={action.busy} onClick={() => moderate("hide", [s.id])}>Hide</button>}
                    <button type="button" className="link" disabled={action.busy} onClick={() => moderate("delete", [s.id])}>Delete</button>
                  </span>
                )}
              </span>
            )}
            <span style={{ display: "grid", justifyItems: "end" }}>
              {formatStart(s.receivedAt, timeZone, now)}
              {canDelete && !moderated && (
                <button type="button" className="link" disabled={action.busy} onClick={() => moderate("delete", [s.id])}>Delete</button>
              )}
            </span>
            <span {...wide} title={s.pageUrl ?? undefined} style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{s.pageUrl ?? "–"}</span>
            <span {...wide}>{s.country === null ? "Unknown" : countryName(s.country)}</span>
            <span {...wide}>
              <span style={{ display: "grid" }}>
                {s.visitorId === null ? "–" : (
                  <Link to="/projects/$projectId/visitors/$visitorId" params={{ projectId, visitorId: s.visitorId }} search={back} title={s.visitorId} data-testid="submission-visitor" style={{ overflow: "hidden", textOverflow: "ellipsis" }}>
                    {s.visitorId}
                  </Link>
                )}
                {s.sessionId !== null && (
                  <Link to="/projects/$projectId/sessions/$sessionId" params={{ projectId, sessionId: s.sessionId }} search={back} data-testid="submission-session">Session</Link>
                )}
              </span>
            </span>
          </div>
        ))}
      </Rows>
      {data && cursor !== null && (
        <div className="more">
          <button type="button" className="link" disabled={loading} onClick={() => void showMore()}>{loading ? "Loading…" : "Show more"}</button>
        </div>
      )}
    </>
  )
}
