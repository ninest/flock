## Events

### Pageviews

The script sends a Pageview when the page is first visible and on single-page navigation (see Setup). Don't send them yourself; only add Custom events.

### Engaged time

The script also measures how long each page is visible in the foreground and sends it as `$engagement` Built-in events: when the page is hidden or left, and before a single-page navigation's next Pageview. The dashboard shows it as visit duration and time on page. Sessions with no `$engagement` (such as Events sent only from a backend) have no duration, rather than 0. Don't send `$engagement` yourself.

### Custom events

Send a Custom event for anything the app cares about:

```js
window.flock?.track("signup", { plan: "pro", seats: 3 })
```

The script adds the page's URL to every Event, gives it a unique ID and sends it in the background. It never throws and doesn't report refused Events.

### Event names

- Not empty, at most 200 characters.
- Names starting with `$` are reserved for Flock's Built-in events (`$pageview`, `$identify`, `$engagement`) and are refused.

### Event properties

- Values should be strings, numbers, booleans or `null`. The server stores any JSON value, but nested objects and arrays aren't broken down or charted: reports show them as JSON text, and only numbers get numeric statistics.
- Property names: at most 200 characters, and names starting with `$` are reserved for Flock (it sets `$url` and `$referrer` itself).
- At most 50 properties per Event, and at most 8 KB of JSON per Event.
- An Event that breaks a rule is refused on its own; the rest of the batch is still stored.
- Recorded URLs lose their query string (except `utm_*` tags) and fragment, so don't rely on data in the URL; put it in properties.

### Identify

In the `persistent` Tracking mode, link the device to the app's own user once they're logged in, with an optional Display name that the dashboard shows instead of the ID:

```js
window.flock?.identify(user.id, { name: user.username })
```

- Use a stable ID from the app's user system. The Display name is trimmed, cut to 200 characters, and ignored when blank. The latest name wins.
- The device's earlier Events and later ones count as that user, and other devices identified with the same ID count as the same Visitor.
- It's safe to call on every page load: it sends again only when the ID or name has changed.
- In the `cookieless` Tracking mode it does nothing.

### Reset

When the user logs out, call Reset so the next person on a shared device isn't counted as them:

```js
window.flock?.reset()
```

Later Events count as a new anonymous Visitor; everything before stays with the user. It sends nothing, and does nothing on a device that isn't identified or in the `cookieless` Tracking mode.

Identify and Reset apply to every open tab of the site on the device, so call them once, not in each tab.

### Ingest HTTP API

Backends and native apps can send Events without the browser script:

```sh
curl -X POST {{BASE_URL}}/api/ingest \
  -H 'content-type: application/json' \
  -d '{"key":"{{PRODUCTION_KEY}}","events":[{"uuid":"5f0c8a1e-3b7d-4c2a-9e61-8d4b2f7a9c03","name":"signup","properties":{"plan":"pro"}}]}'
```

The body is `{ key, events: [...] }`, sent as JSON (`content-type: application/json` or `text/plain`). Each Event has:

- `uuid` (required): a UUID, new for every Event. An Event with a `uuid` the Environment has already seen is ignored but still counted as accepted, so retries are safe.
- `name` (required): the Event name.
- `properties` (optional): the Event properties.
- `timestamp` (optional): an ISO 8601 time. It's kept when it's at most 24 hours old and not in the future; otherwise the time it was received is used.
- `distinct_id` (optional): the Visitor ID, or the app's user ID. It's only used in the `persistent` Tracking mode. In the `cookieless` mode the Visitor comes from the request's IP address and User-Agent, so Events sent from a server count as the server.

A batch can hold many Events; each is checked on its own. The answer is `200`:

```json
{ "accepted": 1, "rejected": [{ "index": 1, "uuid": "…", "reason": "Event names starting with $ are reserved for Built-in events" }] }
```

Errors refuse the whole batch:

- `403` `{"_tag":"UnknownKey","message":"No Environment has this key"}`
- `403` `{"_tag":"OriginNotAllowed","message":"…"}` when a browser request's origin isn't allowed (see Setup)
- `400` with a JSON problem-details body (`{"title":"Bad Request","status":400,"detail":"Request validation failed","errors":[…],…}`) when the body isn't a batch at all: not JSON, or `key` or `events` missing
- `415` with a plain-text message for any other content type, such as `curl -d`'s default `application/x-www-form-urlencoded` (so always pass the `content-type` header)

Requests without an `Origin` header are accepted, with or without a User-Agent, so don't add one: a request with an `Origin` but no User-Agent is treated as a Bot. Requests whose User-Agent looks like a bot or headless browser get `200` with nothing accepted and nothing stored; `curl` and ordinary HTTP libraries are fine.
