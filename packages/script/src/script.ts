// The Flock browser script: plain TypeScript, no Effect, under 2 KB gzipped.
//   <script defer src="https://flock.example.com/flock.js" data-key="pk_production_…"></script>
// Events go to the origin the script was loaded from, unless `data-api` names another.
// `data-mode` is the Project's Tracking mode (ADR 0002), as the dashboard's snippet sets it:
// - cookieless (default): writes no cookies, localStorage or sessionStorage; `identify` and
//   `reset` are no-ops.
// - persistent: stores a random Visitor ID in localStorage (`flock_id`) and sends it with every
//   Event as `distinct_id`; after `identify(id)` (kept in `flock_uid`) Events are sent as `id`,
//   and `identify(id, { name })` also sends the Display name (the last one sent kept in `flock_name`).
//   `reset()` (Reset, on log out) forgets both and stores a new `flock_id`. Every send reads them
//   afresh, so Identify and Reset apply to all open tabs.
//   The snippet may be stale, so the script first asks `/api/ingest/config` for the Project's
//   mode. If the Project is cookieless now, it clears its keys and behaves as cookieless.
// `flock.submit(form, values)` sends a Submission to a Form (not an Event, ADR 0006), with the page
// URL and, in persistent mode, the Visitor ID; the server links it to that Visitor's Session.
// A page's Pageview goes out the first time it is visible (never for a prerendered page or a
// background tab nobody opens); Events tracked before then follow it. Engaged time (ADR 0008):
// while visible, the script adds up the current Pageview's visible time and sends it as a
// `$engagement` when the page is hidden or left and before an SPA route's next Pageview, if it is
// at least a second since the last one.
// Automated browsers (`navigator.webdriver`: Puppeteer, Playwright, Selenium) send nothing at all, and
// `flock.submit` fails there as if Flock couldn't be reached.
const tag = document.currentScript as HTMLScriptElement
const automated = navigator.webdriver
const key = tag.dataset.key
const api = `${tag.dataset.api ?? new URL(tag.src).origin}/api`
const endpoint = `${api}/ingest`

/** A v4 UUID. `crypto.randomUUID` only exists on secure (https) pages; `getRandomValues` works everywhere. */
const uuid = () =>
  "10000000-1000-4000-8000-100000000000".replace(/[018]/g, (c) =>
    (+c ^ (crypto.getRandomValues(new Uint8Array(1))[0]! & (15 >> (+c / 4)))).toString(16))

/** Event properties: string, number, boolean or null values. Names starting with `$` are reserved for Flock. */
export type EventProperties = Record<string, string | number | boolean | null>

let persistent = tag.dataset.mode == "persistent"
/** Values whose write to localStorage failed (storage blocked or full), so they last only for the page. */
const unsaved: Record<string, string | undefined> = {}
/**
 * Reads a stored value. It is read afresh every time, so an Identify or Reset in another tab of the
 * device applies to the next Event this tab sends.
 */
const load = (name: string): string | undefined => {
  try {
    return localStorage.getItem(name) ?? unsaved[name]
  } catch {
    return unsaved[name]
  }
}
/** Stores a value and returns it. If storage refuses it, any older stored value is removed so it can't win. */
const save = (name: string, value: string): string => {
  unsaved[name] = undefined
  try {
    localStorage.setItem(name, value)
  } catch {
    unsaved[name] = value
    forget(name, true)
  }
  return value
}
/** Removes a stored value; `keepUnsaved` keeps its page-only copy. */
const forget = (name: string, keepUnsaved?: boolean) => {
  if (!keepUnsaved) unsaved[name] = undefined
  try {
    localStorage.removeItem(name)
  } catch {}
}
/** The device's own Visitor ID, created on first use. */
const deviceId = () => load("flock_id") ?? save("flock_id", uuid())
/** The ID this device's Events are sent as: the identified ID after Identify, else the device's own. */
const distinctId = () => load("flock_uid") ?? deviceId()
/**
 * Persistent snippets only: settles once the server confirmed the Project's Tracking mode. Until
 * then nothing is stored or sent. If the server can't be asked, the page stays cookieless.
 */
const ready = persistent
  ? fetch(`${endpoint}/config?key=${encodeURIComponent(key!)}`).then((r) => r.json()).then(
    ({ trackingMode }: { trackingMode: string }) => {
      persistent = trackingMode == "persistent"
      if (!persistent) {
        forget("flock_id")
        forget("flock_name")
        forget("flock_uid")
      }
    },
    () => {
      persistent = false
    }
  )
  : undefined
/** Runs `f` now, or once a persistent snippet's Tracking mode is confirmed (in call order). */
const whenReady = (f: () => void) => (ready ? ready.then(f) : f())

/** Sends one Event now; call it only once the Tracking mode is settled. */
const post = (name: string, properties: Record<string, unknown>, $url = location.href, id = uuid()) => {
  if (automated) return
  const distinct_id = persistent ? distinctId() : undefined
  const event = { uuid: id, name, distinct_id, properties: { ...properties, $url } }
  const body = JSON.stringify({ key, events: [event] })
  // A string body goes as text/plain, which needs no CORS preflight; keepalive lets it outlive
  // page unload. Not sendBeacon: browsers send that as a "ping", and EasyPrivacy blocks every
  // third-party ping (`*$ping,third-party`), so adblockers would drop the Events.
  fetch(endpoint, { method: "POST", body, keepalive: true }).catch(() => {})
}

/** Whether a person can see the page: not hidden in a background tab, and not being prerendered. */
const visible = () => document.visibilityState == "visible" && !(document as { prerendering?: boolean }).prerendering
/** The page has been visible, so its Pageview went out. Until then, Events wait in `waiting`. */
let shown = false
const waiting: Array<() => void> = []

const send = (name: string, properties: Record<string, unknown> = {}) => {
  const $url = location.href
  const event = () => whenReady(() => post(name, properties, $url))
  shown ? event() : waiting.push(event)
}

let lastUrl: string | undefined
/** The current Pageview's UUID. */
let pageviewId: string | undefined
/** Its visible time not sent yet, in ms, besides the stretch running since `visibleSince` (while visible). */
let engaged = 0
let visibleSince: number | undefined

/** Adds the running stretch to `engaged`, and sends it as a `$engagement` once it is a second or more. */
const sendEngagedTime = () => {
  const now = Date.now()
  if (visibleSince != null) engaged += now - visibleSince
  visibleSince = visible() ? now : undefined
  if (engaged < 1000 || !pageviewId) return
  const properties = { $pageview_id: pageviewId, $engaged_ms: Math.round(engaged) }
  const $url = lastUrl
  engaged = 0
  whenReady(() => post("$engagement", properties, $url))
}

const pageview = () => {
  if (location.href === lastUrl) return
  sendEngagedTime()
  lastUrl = location.href
  const $url = lastUrl
  const id = pageviewId = uuid()
  engaged = 0
  visibleSince = visible() ? Date.now() : undefined
  whenReady(() => post("$pageview", { $referrer: document.referrer }, $url, id))
}

// SPA navigation: the app calls pushState; back and forward fire popstate. A page not shown yet
// sends the URL it is on once it is.
const routeChanged = () => shown && pageview()
const pushState = history.pushState
history.pushState = function (...args: Parameters<History["pushState"]>) {
  pushState.apply(this, args)
  routeChanged()
}
addEventListener("popstate", routeChanged)

/** Identify options: `name` is the Display name, such as the person's username, shown instead of `id`. */
export type IdentifyOptions = { name?: string }

/**
 * Links this device to `id` from the app's own user system. Persistent mode only. An already linked
 * device sends again only when `name` (trimmed, at most 200 characters, ignored when blank) differs from the last one it sent (kept in `flock_name`), so it
 * can be called on every page load.
 */
const identify = (id: string, options?: IdentifyOptions) =>
  whenReady(() => {
    if (!persistent || !id) return
    // Cleaned as the server does, so a name that only differs in spaces isn't sent again.
    const name = options?.name?.trim().slice(0, 200) || undefined
    const changed = id != distinctId()
    if (!changed && (name == null || name == load("flock_name"))) return
    save("flock_uid", id)
    if (name != null) save("flock_name", name)
    else forget("flock_name") // another account: its name is unknown
    post("$identify", name == null ? { $anon_distinct_id: deviceId() } : { $anon_distinct_id: deviceId(), $name: name })
  })

/**
 * Reset: forgets who this device is, e.g. on log out, so later Events count as a new anonymous
 * Visitor. Persistent mode, identified devices only.
 */
const reset = () =>
  whenReady(() => {
    if (!persistent || !load("flock_uid")) return
    forget("flock_uid")
    forget("flock_name")
    save("flock_id", uuid())
  })

/** Why `flock.submit` failed: `code` is the validation code (with `field`), the server's error tag, or `network`. */
export type SubmitError = Error & { name: "FlockSubmitError"; code: string; field?: string }

/**
 * Sends a Submission to the Form named `form`, with the page URL and, in persistent mode, the Visitor
 * ID. Resolves to its ID; rejects with a `SubmitError`.
 */
const submit = (form: string, values: Record<string, unknown>): Promise<{ id: string }> => {
  const pageUrl = location.href
  const fail = (code: string, message: string, field?: string): never => {
    throw Object.assign(new Error(message), { name: "FlockSubmitError", code, field })
  }
  return Promise.resolve(ready).then(() =>
    automated ? fail("network", "Flock can't be reached") : fetch(`${api}/forms/${encodeURIComponent(key!)}/${encodeURIComponent(form)}/submissions`, {
      method: "POST",
      // text/plain, like Events: no CORS preflight. `_website` is the honeypot field (HONEYPOT_FIELD
      // in @flock/shared): people leave it empty, so the script does too.
      body: JSON.stringify({ values, pageUrl, distinctId: persistent ? distinctId() : undefined, _website: "" })
    }).then(
      (r) => r.json().then((body) => r.ok ? body : fail(body.code ?? body._tag, body.message, body.field), () => fail("network", `Flock answered ${r.status}`)),
      () => fail("network", "Flock can't be reached")
    )
  )
}

declare global {
  interface Window {
    flock: {
      track: (name: string, properties?: EventProperties) => void
      identify: (id: string, options?: IdentifyOptions) => void
      reset: () => void
      submit: (form: string, values: Record<string, unknown>) => Promise<{ id: string }>
    }
  }
}
window.flock = { track: send, identify, reset, submit }

/**
 * On a visibility change: the first time the page is visible, its Pageview and then the Events tracked
 * before; later, the Engaged time so far (counting starts again when it is shown).
 */
const visibilityChanged = () => {
  if (shown) return sendEngagedTime()
  if (!visible()) return
  shown = true
  pageview()
  for (const event of waiting.splice(0)) event()
}
document.addEventListener("visibilitychange", visibilityChanged)
document.addEventListener("prerenderingchange", visibilityChanged)
addEventListener("pagehide", visibilityChanged)
visibilityChanged()
