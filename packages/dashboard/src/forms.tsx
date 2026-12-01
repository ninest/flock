// The Forms tab: a Project's Forms, a new Form with its fields (owners), and one Form's
// Submissions in the selected Environment, newest first (ADR 0006). Owners change a Form's
// label and fields and delete it; a removed field's values still show on its Submissions.
// Public Forms have Moderation: the list and the tab show how many Submissions await approval, and
// owners approve, hide, unhide or delete Submissions, one at a time or several at once.
import {
  currentFields,
  type Environment,
  type FieldType,
  type Form,
  hasMaxLength,
  type ModerationAction,
  MAX_LENGTH,
  type NewFormField,
  type ProjectId,
  type Submission,
  type SubmissionStatus
} from "@flock/shared"
import { Link, useNavigate } from "@tanstack/react-router"
import { type FormEvent, useEffect, useState } from "react"
import { request } from "./api.ts"
import { htmlSnippet, scriptSnippet } from "./form-snippets.ts"
import { countryName, formatCount } from "./format.ts"
import { type ProjectSearch, sharedSearch } from "./project-search.ts"
import { formatStart } from "./sessions.tsx"
import { Notice, pending, Rows, useAction, useNow, wide } from "./ui.tsx"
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
        {open ? <FormPage projectId={projectId} form={open} environment={environment} timeZone={timeZone} back={back} isOwner={isOwner} onChanged={reload} /> : forms ? <Notice alert>No Form named {search.form}.</Notice> : pending(error, "the Form")}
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
  /** Empty: the type's default. */
  readonly maxLength: string
}

let nextKey = 0
const blankField = (): DraftField => ({ key: nextKey++, name: "", type: "text", required: false, maxLength: "" })

const toNewField = (draft: DraftField): NewFormField => ({
  name: draft.name.trim(),
  type: draft.type,
  required: draft.required,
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

/** One Form: its fields, how to send to it, and its Submissions in the selected Environment. */
const FormPage = ({ projectId, form, environment, timeZone, back, isOwner, onChanged }: {
  projectId: ProjectId
  form: Form
  environment: Environment
  timeZone: string
  back: ProjectSearch
  isOwner: boolean
  onChanged: () => void
}) => {
  const action = useAction()
  const formName = form.name
  const change = (call: Parameters<typeof request>[0]) =>
    void action.run(async () => {
      await request(call)
      onChanged()
    })
  const isPublic = form.visibility === "public"
  const navigate = useNavigate()
  const rename = () => {
    const label = window.prompt("Form label (its URL name stays the same)", form.label)?.trim()
    if (label === undefined || label === "" || label === form.label) return
    change((api) => api.forms.update({ params: { projectId, formName }, payload: { label } }))
  }
  const deleteForm = () => {
    if (!window.confirm(`Delete the Form "${form.label}" and all its Submissions in every Environment? This can't be undone.`)) return
    void action.run(async () => {
      await request((api) => api.forms.delete({ params: { projectId, formName } }))
      onChanged()
      await navigate({ to: "/projects/$projectId", params: { projectId }, search: { ...back, tab: "forms" } })
    })
  }
  const removeField = (fieldName: string) => {
    if (!window.confirm(`Remove the field "${fieldName}"? New Submissions can't have it, but the values already sent stay visible here.`)) return
    change((api) => api.forms.removeField({ params: { projectId, formName, fieldName } }))
  }
  return (
  <>
    <div className="section-head">
      <h1>{form.label}</h1>
      {isOwner && (
        <div className="actions">
          <button type="button" className="link" disabled={action.busy} onClick={rename}>Rename</button>
          <button type="button" className="link" disabled={action.busy} onClick={deleteForm}>Delete Form</button>
        </div>
      )}
    </div>
    <p className="dim">
      Sites send Submissions to <code>{form.name}</code> with the <code>{environment.name}</code> key, from one of its allowed origins.
    </p>
    {environment.allowedOrigins.length === 0 && (
      <p role="status" className="warning">
        The <code>{environment.name}</code> Environment has no allowed origins, so this Form accepts no Submissions there.{" "}
        Add your website's origin in <Link to="/projects/$projectId/settings" params={{ projectId }} search={environment.name === "production" ? {} : { env: environment.name }}>Project settings</Link>.
      </p>
    )}
    <p>
      {isOwner
        ? (
          <label>
            Visibility{" "}
            <select
              value={form.visibility}
              disabled={action.busy}
              onChange={(e) => change((api) => api.forms.update({ params: { projectId, formName }, payload: { visibility: e.target.value as Form["visibility"] } }))}
            >
              <option value="private">Private: only Members read Submissions</option>
              <option value="public">Public: anyone reads them through the read API</option>
            </select>
          </label>
        )
        : <>Visibility: {isPublic ? "public" : "private"}</>}
    </p>
    {isPublic && (
      <p>
        {isOwner
          ? (
            <label>
              Moderation{" "}
              <select
                value={form.moderation}
                disabled={action.busy}
                onChange={(e) => change((api) => api.forms.update({ params: { projectId, formName }, payload: { moderation: e.target.value as Form["moderation"] } }))}
              >
                <option value="hold">Hold new Submissions until approved</option>
                <option value="show">Show new Submissions immediately</option>
              </select>
            </label>
          )
          : <>Moderation: {form.moderation === "hold" ? "new Submissions are held until approved" : "new Submissions show immediately"}</>}
      </p>
    )}
    {isPublic && (
      <p className="dim">
        Sites read visible Submissions, without Private fields, from{" "}
        <code>GET {location.origin}/api/forms/{environment.key}/{form.name}/submissions</code>. Add <code>?field=value</code> to filter.
      </p>
    )}
    {action.alert}
    <Rows
      columns={[
        { label: "Field" },
        { label: "Type", width: 100 },
        { label: "Required", width: 80 },
        { label: "Private", width: 72 },
        { label: "Max length", width: 96, wide: true },
        ...(isOwner ? [{ label: "", width: 72 }] : [])
      ]}
    >
      {form.fields.map((f) => (
        <div key={f.name} role="row" className="row" style={f.removed ? { color: "var(--muted)" } : undefined}>
          <span style={{ fontFamily: "var(--mono)" }}>{f.name}{f.removed && " (removed)"}</span>
          <span>{typeLabel(f.type)}</span>
          <span>
            {isOwner && !f.removed
              ? (
                <input
                  type="checkbox"
                  aria-label={`${f.name} is required`}
                  checked={f.required}
                  disabled={action.busy}
                  onChange={(e) =>
                    change((api) => api.forms.updateField({ params: { projectId, formName, fieldName: f.name }, payload: { required: e.target.checked } }))}
                />
              )
              : f.removed ? "–" : f.required ? "Yes" : "No"}
          </span>
          <span>
            {isOwner && !f.removed
              ? (
                <input
                  type="checkbox"
                  aria-label={`${f.name} is a Private field`}
                  title="A Private field's values are never shown by the read API"
                  checked={f.private}
                  disabled={action.busy}
                  onChange={(e) =>
                    change((api) => api.forms.updateField({ params: { projectId, formName, fieldName: f.name }, payload: { private: e.target.checked } }))}
                />
              )
              : f.removed ? "–" : f.private ? "Yes" : "No"}
          </span>
          <span {...wide}>{f.maxLength === null ? "–" : formatCount(f.maxLength)}</span>
          {isOwner && (
            <span>
              {!f.removed && <button type="button" className="link" disabled={action.busy} onClick={() => removeField(f.name)}>Remove</button>}
            </span>
          )}
        </div>
      ))}
    </Rows>
    {isOwner && <AddField projectId={projectId} form={form} onAdded={onChanged} />}
    <h2>Sending</h2>
    <p className="dim">From a page that loads the Flock script:</p>
    <Snippet label="flock.submit snippet" text={scriptSnippet(form)} />
    <p className="dim">Or a plain HTML form, which needs no JavaScript:</p>
    <Snippet label="HTML form snippet" text={htmlSnippet(form, { origin: window.location.origin, key: environment.key })} />
    <RedirectSetting key={form.redirectUrl ?? ""} projectId={projectId} form={form} isOwner={isOwner} onChange={onChanged} />
    <h2>Submissions</h2>
    <SubmissionRows key={`${environment.id}-${form.name}`} projectId={projectId} form={form} environment={environment} timeZone={timeZone} back={back} isOwner={isOwner} />
  </>
  )
}

/** A new field on an existing Form. Submissions sent before it simply lack it. */
const AddField = ({ projectId, form, onAdded }: { projectId: ProjectId; form: Form; onAdded: () => void }) => {
  const action = useAction()
  const [draft, setDraft] = useState<DraftField>(blankField)
  const add = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    void action.run(async () => {
      await request((api) => api.forms.addField({ params: { projectId, formName: form.name }, payload: toNewField(draft) }))
      setDraft(blankField())
      onAdded()
    })
  }
  return (
    <form onSubmit={add} className="form" style={{ maxWidth: "none" }}>
      <div className="inline-form">
        <input aria-label="New field name" placeholder="New field" required value={draft.name} pattern={NAME_PATTERN} title={NAME_HINT} onChange={(e) => setDraft({ ...draft, name: e.target.value })} style={{ fontFamily: "var(--mono)" }} />
        <select aria-label="New field type" value={draft.type} onChange={(e) => setDraft({ ...draft, type: e.target.value as FieldType, maxLength: "" })}>
          {FIELD_TYPES.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
        </select>
        <label><input type="checkbox" checked={draft.required} onChange={(e) => setDraft({ ...draft, required: e.target.checked })} /> Required</label>
        <button type="submit" className="btn" disabled={action.busy}>Add field</button>
      </div>
      <p className="dim">A field's type can't change later: remove it and add a new one instead.</p>
      {action.alert}
    </form>
  )
}

const Snippet = ({ label, text }: { label: string; text: string }) => {
  const [copied, setCopied] = useState(false)
  const copy = () =>
    void navigator.clipboard.writeText(text).then(() => {
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    })
  return (
    <div style={{ position: "relative" }}>
      <pre className="snippet" aria-label={label}>{text}</pre>
      <button type="button" className="link" onClick={copy} style={{ position: "absolute", top: 8, right: 8 }}>{copied ? "Copied" : "Copy"}</button>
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
    return <>{hint}<p>Redirects to: {form.redirectUrl ?? "the page the form is on"}</p></>
  }
  return (
    <form onSubmit={save} className="form">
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
        <a href={exportUrl} download data-testid="export-submissions">Export CSV</a>
      </div>
      {moderated && (
        <div className="inline-form">
          <label>
            Show{" "}
            <select aria-label="Submission status" value={status ?? ""} onChange={(e) => filterBy(e.target.value === "" ? undefined : e.target.value as SubmissionStatus)}>
              <option value="">All</option>
              <option value="held">Awaiting approval</option>
              <option value="visible">Visible</option>
              <option value="hidden">Hidden</option>
            </select>
          </label>
          {canModerate && chosen.length > 0 && (
            <span className="actions" data-testid="bulk-moderation">
              <span>{formatCount(chosen.length)} selected:</span>
              {(["approve", "hide", "unhide", "delete"] as const).map((what) => (
                <button key={what} type="button" className="link" disabled={action.busy} onClick={() => moderate(what, chosen)}>{ACTION_LABEL[what]}</button>
              ))}
            </span>
          )}
        </div>
      )}
      {action.alert}
      <Rows
        testId="submissions"
        columns={[
          ...(canModerate ? [{ label: "", width: 28 }] : []),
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
            {canModerate && (
              <span>
                <input type="checkbox" aria-label="Select Submission" checked={selected.has(s.id)} onChange={(e) => toggle(s.id, e.target.checked)} />
              </span>
            )}
            <dl className="submission-values">
              {form.fields.filter((f) => f.name in s.values).map((f) => (
                <div key={f.name}>
                  <dt title={f.removed ? "This field was removed" : undefined}>{f.name}{f.removed && " (removed)"}</dt>
                  <dd>{showValue(s.values[f.name])}</dd>
                </div>
              ))}
            </dl>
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
            <span>{formatStart(s.receivedAt, timeZone, now)}</span>
            <span {...wide} title={s.pageUrl ?? undefined} style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{s.pageUrl ?? "–"}</span>
            <span {...wide}>{s.country === null ? "Unknown" : countryName(s.country)}</span>
            <span {...wide} style={{ display: "grid" }}>
              {s.visitorId === null ? "–" : (
                <Link to="/projects/$projectId/visitors/$visitorId" params={{ projectId, visitorId: s.visitorId }} search={back} title={s.visitorId} data-testid="submission-visitor" style={{ overflow: "hidden", textOverflow: "ellipsis" }}>
                  {s.visitorId}
                </Link>
              )}
              {s.sessionId !== null && (
                <Link to="/projects/$projectId/sessions/$sessionId" params={{ projectId, sessionId: s.sessionId }} search={back} data-testid="submission-session">Session</Link>
              )}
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
