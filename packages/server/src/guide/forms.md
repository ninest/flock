## Forms

A Form collects Submissions from the site, such as newsletter sign-ups, contact messages, comments or a guestbook. A Project owner creates each Form and its fields in the Flock dashboard (the Project's Forms tab); there's no way to create one from code. Sites send Submissions to a Form by its URL name, `<FORM_NAME>` below, with an Environment's key, so each Environment keeps its own Submissions. A Project guide lists the Project's Forms with their fields and ready-made snippets under This Project.

### Submissions are not Events

Flock never creates an Event for a Submission, and Submissions never show up in reports or in Custom event counts. If the owner wants sign-ups counted, send a Custom event yourself after the Submission is accepted:

```js
window.flock?.submit("<FORM_NAME>", values).then(() => window.flock?.track("signup"))
```

### Allowed origins for Forms

Submissions are only accepted from an allowed origin of the Environment whose key they're sent with (see Setup for the patterns). This is stricter than for Events:

- A request without an `Origin` header is refused, so Submissions can only come from a web page: not from `curl`, a backend or a native app.
- An Environment with **no** allowed origins accepts no Submissions at all. `production` starts with none, so its Forms take nothing until a Project owner adds the site's host (for example `example.com`) to production's allowed origins in the Project's Settings. New non-production Environments start with `localhost` and `*.ts.net`, so local testing works with the dev key.

A refused Submission gets `403` `OriginNotAllowed` (`flock_code=origin_not_allowed` for a plain HTML post). It's not a bug in your code: ask a Project owner to add the origin.

### Sending with the browser script

On a page that loads the script, send a Submission with `flock.submit(form, values)`:

```js
window.flock?.submit("<FORM_NAME>", { email: "ada@example.com", message: "Hello" })
  .then(({ id }) => { /* show a thank-you message */ })
  .catch((error) => { /* error.code, error.field and error.message say what went wrong */ })
```

- It sends to the Environment of the tag's `data-key`, with the page's URL. In the `persistent` Tracking mode it also sends the Visitor ID, so the dashboard links the Submission to that Visitor and their Session.
- It resolves to `{ id }`, the new Submission's ID, and rejects with an `Error` named `FlockSubmitError` whose `code` is one of the codes under Errors below (the validation code, or the error's `_tag`, such as `OriginNotAllowed`), or `network` when Flock can't be reached. `field` names the field to blame, when there is one.
- It fills in the honeypot field for you (see below).
- Unlike `track`, it returns a promise, so handle the rejection. `window.flock?.submit` is `undefined` when the script hasn't loaded or is blocked (see Setup).

Values are keyed by field name:

- `text`, `long_text`, `email` and `url`: strings. An `email` must look like an address (at most 254 characters), a `url` must be an absolute `http` or `https` URL (at most 2,048 characters), and `text` and `long_text` have a maximum length, 200 and 5,000 characters unless the owner set another.
- `number`: a JavaScript number, not a string, so convert input values with `Number(...)`.
- `checkbox`: `true` or `false`. A required checkbox must be `true`.
- `json`: any JSON value, at most 8 KB.
- Leave out an empty optional field, or send `null` or `""`. Sending a field the Form doesn't have is an error, so don't add extras.

### Plain HTML forms

A plain `<form>` posts to the Form without any JavaScript:

```html
<form method="post" action="{{BASE_URL}}/api/forms/{{PRODUCTION_KEY}}/<FORM_NAME>/submissions">
  <label>email <input type="email" name="email" required></label>
  <label>message <textarea name="message"></textarea></label>
  <div hidden aria-hidden="true"><input type="text" name="_website" tabindex="-1" autocomplete="off"></div>
  <button type="submit">Send</button>
</form>
```

- Each input's `name` is a field name. A ticked checkbox sends `on` and an unticked one sends nothing; numbers and JSON are parsed from their text.
- Pick the key per build environment, as for the script tag (see Setup).
- After the post, the browser is redirected (`303`) to the Form's redirect URL if the owner set one, otherwise back to the page the form was on (from the `Referer` header). Flock adds a marker to the URL's query string, replacing any marker already there and keeping other parameters:
  - `flock=success` when the Submission was accepted
  - `flock=error&flock_code=<code>` when it was refused, with `&flock_field=<field>` when one field is to blame, for example `?flock=error&flock_code=required&flock_field=email`

  Read the marker on that page to show a thank-you or an error message. The codes are listed under Errors below.
- With no redirect URL and no `Referer` (for example under `Referrer-Policy: no-referrer`), there's nowhere to send the visitor, so the answer is the JSON one instead. Keep the default referrer policy on the form's page, or ask the owner to set a redirect URL.

### The honeypot field

`_website` is Flock's honeypot field. People never see it, so they leave it empty, while naive bots fill it in. A Submission with it filled looks accepted (`200` with an ID, or `flock=success`) but is dropped. `flock.submit` always sends it empty for you; in a hand-written HTML form, keep the hidden `_website` input exactly as in the example above. Submissions from bot or headless-browser User-Agents are dropped the same way.

### Errors

A refused Submission gets a JSON body with `_tag` and `message`, for example `400` `{"_tag":"SubmissionInvalid","code":"required","field":"email","message":"\"email\" is required"}`. Validation names the first field that doesn't fit. A plain HTML post gets the same refusal as a redirect marker instead.

| `flock_code` (redirect) | Status | `_tag` (JSON) | `error.code` (`flock.submit`) | When |
| --- | --- | --- | --- | --- |
| `unknown_field` | 400 | `SubmissionInvalid` | `unknown_field` | a value for a field the Form doesn't have |
| `required` | 400 | `SubmissionInvalid` | `required` | a required field is empty, or a required checkbox isn't ticked |
| `wrong_type` | 400 | `SubmissionInvalid` | `wrong_type` | a value doesn't fit the field's type, such as a bad email address or a number sent as text |
| `too_long` | 400 | `SubmissionInvalid` | `too_long` | a value is longer than the field allows |
| `origin_not_allowed` | 403 | `OriginNotAllowed` | `OriginNotAllowed` | the page's origin isn't allowed, the request has no `Origin`, or the Environment has no allowed origins |
| `too_many_submissions` | 429 | `TooManySubmissions` | `TooManySubmissions` | one IP address sent more than 10 Submissions to the Environment in a minute |
| `unknown_key` | 403 | `UnknownKey` | `UnknownKey` | no Environment has the key |
| `form_not_found` | 404 | `FormNotFound` | `FormNotFound` | the Project has no Form with that URL name |

`SubmissionInvalid` also carries `code` and `field`; `flock.submit` copies them to the error.

### Public Forms and Moderation

A Form is private by default: only the Project's Members see its Submissions, in the dashboard. An owner can make a Form public, for comments or a guestbook, so that anyone can read its visible Submissions through the read API below.

A public Form's Moderation is `hold` by default: new Submissions are held until an owner approves them in the dashboard, so a test comment doesn't show up on the site straight away. Tell your user, so they don't take it for a bug. An owner can switch the Form to `show` to make new Submissions visible right away, and can hide or delete any Submission.

### Reading a public Form

Anyone, from any site or server, can read a public Form's visible Submissions:

```sh
curl '{{BASE_URL}}/api/forms/{{PRODUCTION_KEY}}/<FORM_NAME>/submissions?_limit=20'
```

```json
{ "submissions": [{ "id": "…", "receivedAt": "2026-05-01T09:00:00.000Z", "values": { "name": "Ada", "message": "Hello" } }], "nextCursor": "…" }
```

- Only visible Submissions are returned, newest first: never held or hidden ones.
- Private fields are never returned, nor the page URL, country or Visitor. Only Members see those, in the dashboard.
- `_limit` sets the page size (1 to 100, default 20). Pass `nextCursor` as `_cursor` to get the next, older page; it's `null` on the last page.
- Any other query parameter filters by equality on a public, non-JSON field, for example `?post_id=abc` to show one post's comments (checkbox filters take `true` or `false`). Filtering on a field the Form doesn't have, a Private field or a JSON field gets `400` `SubmissionFilterInvalid`.
- A private Form answers `404` `FormNotFound`, like a missing one, and an unknown key gets `403` `UnknownKey`.
