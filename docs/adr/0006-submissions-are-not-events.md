# Submissions are not Events, and need an allowed Origin

Forms collect data that sites keep and show, such as subscriber emails, comments and a guestbook. A Submission is its own kind of record, not a Custom event. Submissions are moderated, hidden, deleted, read through a public API and exported, while Events are append-only, size-capped and only aggregated. Flock never creates an Event for a Submission. A site that wants one sends it itself. When the browser script sends a Submission, the Submission records the sender's Visitor and Session as a link only.

Submissions are accepted only from an allowed Origin of their Environment. Unlike Events, a Submission with no Origin is rejected, and a Form takes nothing until its Environment lists at least one allowed origin. Browsers always attach Origin to cross-site `fetch` calls and form POSTs, and pages can't forge it, so this stops any other website from posting to a Form through its visitors' browsers. It does not stop scripted posts with a forged Origin. Those are handled by rate limits, a honeypot field and Moderation (held for approval by default on public Forms) until a CAPTCHA is added.

## Considered Options

- **Submissions as Custom events with extra properties**: rejected. Event properties are capped and meant for counting, Events can't be hidden or approved, and a public read API over Events would expose analytics data.
- **Accept a missing Origin, as Events do**: rejected. Events allow it for backends and mobile apps, but every Form sender is a web page, and a missing Origin is the easiest way to post from outside one.
