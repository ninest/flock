## Setup

### Add the script

Add this tag once per page. In a single-page app, put it in the root layout or `index.html` so it loads only once:

```html
<script defer src="{{BASE_URL}}/flock.js" data-key="{{PRODUCTION_KEY}}" data-mode="{{TRACKING_MODE}}"></script>
```

- `data-key` is the public key of an Environment (see below). Keys are public, since they ship in every page.
- `data-mode` is the Project's Tracking mode, `cookieless` or `persistent` (see below). Leaving it out means `cookieless`.
- The script sends a Pageview as soon as the page is visible: at once for a normal page load, but a page opened in a background tab or prerendered waits until someone looks at it, and Custom events tracked meanwhile follow its Pageview. Events go to the origin the script came from, or to `data-api` if the tag sets it.
- In automated browsers (`navigator.webdriver` is true, as in Playwright, Puppeteer and Selenium) the script sends nothing at all, and `flock.submit` rejects with `network`. To check an integration from an automated browser, make `navigator.webdriver` false first (Playwright: `addInitScript` that redefines it), or watch the requests in a normal browser.

The script reads its settings from its own tag (`document.currentScript`), so it must be loaded as a plain classic `<script src>`. Bundling it, importing it or loading it with `type="module"` doesn't work. Inserting the tag from your own code does work, for example to skip it when the visitor has opted out:

```js
const tag = document.createElement("script")
tag.src = "{{BASE_URL}}/flock.js"
tag.dataset.key = "{{PRODUCTION_KEY}}"
tag.dataset.mode = "{{TRACKING_MODE}}"
document.head.append(tag)
```

### Choose the key per build environment

Each Environment of a Project (for example `production` and `dev`) has its own key, and its Events are kept apart. Pick the key from the app's own build environment, such as an environment variable, so that only production builds send to `production` and local testing never pollutes production data:

- production builds: `{{PRODUCTION_KEY}}`
- local development, previews and staging: `{{DEV_KEY}}`, the key of a non-production Environment

Don't hard-code the production key in a file every build uses. If the Project has no non-production Environment yet, ask a Project owner to add one in the Project's Settings.

### Allowed origins

Each Environment has a list of allowed origins. Events from a browser (any request with an `Origin` header) are only accepted when the page's host matches the list. The scheme and port are ignored. Entries can be:

- `example.com`: exactly that host
- `*.example.com`: any subdomain of `example.com`, but not `example.com` itself
- `localhost`
- `*`: any origin

When the list is empty, which is the default for `production`, any public host is accepted, and production **refuses** these on purpose:

- `localhost` and names ending in `.localhost`, `.local`, `.internal`, `.lan`, `.home.arpa` or `.ts.net`
- private and reserved IP addresses: `127.0.0.0/8`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `169.254.0.0/16`, `100.64.0.0/10`, `0.0.0.0/8`, and loopback, private and link-local IPv6
- single-label hosts such as `myserver`
- pages opened from `file://` (their `Origin` is `null`)

New non-production Environments start with `localhost` and `*.ts.net` allowed, which is why local testing should use the dev key. A refused batch gets `403` with `OriginNotAllowed`; the script doesn't report it anywhere, so check the browser's network tab for `/api/ingest` responses. Project owners edit allowed origins in the Project's Settings.

Requests without an `Origin` header (servers, native apps, `curl`) aren't browser requests and are accepted from anywhere. Don't fake an `Origin`.

### Tracking modes

A Project has one Tracking mode, and the snippet's `data-mode` should match it (`{{TRACKING_MODE}}` for this Project):

- `cookieless` (the default) stores nothing on the device: no cookies, `localStorage` or `sessionStorage`. A Visitor is recognized by a hash of their IP address and User-Agent with a salt that changes every day, so the same person counts as a new Visitor each day. `identify` and `reset` do nothing.
- `persistent` stores a random Visitor ID in `localStorage` (`flock_id`, plus `flock_uid` and `flock_name` after Identify) and sends it with every Event, so Visitors are recognized across days, and Identify works. Storing an ID on the device may need the visitor's consent where privacy law requires it; tell your user so they can decide.

With `data-mode="persistent"`, the script first asks the server for the Project's current Tracking mode before it stores or sends anything. If the Project is cookieless now, it deletes its stored IDs and behaves as cookieless.

### Single-page apps

- Navigation through `history.pushState` and the back and forward buttons (`popstate`) is recorded as a Pageview automatically. Don't send your own Pageviews, or they count twice. Pushing the URL the page is already on isn't counted again.
- Navigation through `history.replaceState` and hash-only routing (`#/route`) are **not** recorded. Flock also drops the fragment from every URL, so all hash routes count as the same page. If the app's router navigates with either, those page changes are missing from the reports; tell your user about the gap.
- Flock drops query strings from recorded URLs except `utm_*` tags.

### TypeScript

The script has no package or published types. Declare `window.flock` yourself; it's optional because the script may not have loaded (or may be blocked):

```ts
declare global {
  interface Window {
    flock?: {
      track: (name: string, properties?: Record<string, string | number | boolean | null>) => void
      identify: (id: string, options?: { name?: string }) => void
      reset: () => void
      submit: (form: string, values: Record<string, unknown>) => Promise<{ id: string }>
    }
  }
}
export {}
```

### Calls made before the script loads

`window.flock` only exists once the script has run. With `defer`, that's after the HTML has been parsed. Calls made earlier fail (`window.flock` is undefined) and are lost: there's no built-in queue. Calls made after it has run are kept in order, even while a persistent snippet is still checking the Tracking mode.

If the app may call Flock early (for example, from code that runs at page load), keep a small queue on the site side:

```js
function withFlock(call) {
  if (window.flock) return call(window.flock)
  // Deferred scripts run before DOMContentLoaded fires.
  document.addEventListener("DOMContentLoaded", () => window.flock && call(window.flock), { once: true })
}

withFlock((flock) => flock.track("app_opened"))
```

If you insert the tag from your own code, listen for the tag's `load` event instead of `DOMContentLoaded`.

### No opt-out or debug mode

There's no built-in opt-out attribute or switch, and no debug mode or console logging. To respect an opt-out, don't add the tag (insert it from your own code, as above). To debug, watch the `/api/ingest` requests and their responses in the browser's network tab.
