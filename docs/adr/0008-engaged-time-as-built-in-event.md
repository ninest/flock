# Engaged time is a Built-in event that never starts a Session

Visit duration used to be the gap from a Session's first Event to its last, so every one-page visit read as 0 seconds, however long the person read. Flock now measures Engaged time: how long a page was visible in the foreground. The browser script sends a `$engagement` Built-in event for the current Pageview each time the page is hidden or before an SPA navigation, carrying the visible time since its last one (nothing under a second). A Pageview's Engaged time is the sum of its `$engagement` events, so a lost send loses one stretch, not the whole Pageview.

A `$engagement` event belongs to the Session of the Pageview it measures and extends that Session; it never starts a Session, even when it arrives more than 30 minutes after the Pageview (a long read). It doesn't count toward Bounce (a Session with a single Pageview and no Custom events), and timelines and per-Session counts fold it into its Pageview instead of listing it. Sessions with no `$engagement` events (older data, server or native senders, a lost last send) have unknown Engaged time and are left out of visit duration and time on page averages, never counted as 0 or given the old gap-based time.

## Considered Options

- **Engaged time outside the Event model** (a signal that updates the Pageview or Session in place): rejected. It needs its own ingest path, dedupe and storage, while an Event reuses all of it and can show in the Session timeline.
- **Wall time from arrival to leaving**: rejected. A tab left in the background would count as an hours-long visit.
- **Fall back to the gap-based time for Sessions without Engaged time**: rejected. Mixing two measurements in one average misleads.
