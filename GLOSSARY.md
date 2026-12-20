# Flock

Self-hostable, event-based analytics for websites and apps. One deployment can serve several people, each tracking their own projects.

## Tenancy

**Instance**:
One running deployment of Flock, with its own data and settings.
_Avoid_: Server, deployment, tenant

**Member**:
A person with a login on an Instance, who uses the dashboard.
_Avoid_: User, account (a "user" is ambiguous with the people being tracked)

**Instance admin**:
A Member who manages Instance-wide settings, such as whether open sign-up is allowed, and sends invites.
_Avoid_: Superuser, owner

**Open sign-up**:
An Instance setting that lets anyone create a Member login without an invite. Off by default.

**Invite**:
A one-time offer that lets a specific person become a Member, which works even when Open sign-up is off.

## Tracking

**Project**:
One thing being tracked (a website, mobile app or backend), with its own key and dashboard.
_Avoid_: Site, property, app

**Project owner**:
A Member who manages a Project: its settings, keys, Environments and who it is shared with. A Project always has at least one, so a Member who is the only owner of a Project can't be removed from the Instance until another Member owns it.

**Project viewer**:
A Member a Project is shared with read-only: they see its reports for every Environment but can't change or delete anything.
_Avoid_: Guest, read-only member

**Environment**:
A separate data stream inside a Project, with its own keys. Every Project starts with `production`. Others, such as `dev`, can be added for testing.
_Avoid_: Stage, mode, dev project

**Event**:
A single recorded occurrence in an Environment, with a name, a timestamp, a Visitor, a Session and a set of Event properties.
_Avoid_: Hit, action

**Custom event**:
An Event whose name the tracked app chooses (such as `login_clicked` or `game_completed`), rather than one Flock defines.
_Avoid_: Goal, conversion

**Built-in event**:
An Event Flock defines itself. Its name starts with `$`, which is reserved for Flock.

**Pageview**:
The Built-in event named `$pageview`, which the browser script sends automatically the first time a page is visible. A page that is never shown, or that an automated browser loads, has none.

**Event property**:
A key-value pair attached to an Event, such as the URL or a custom field.
_Avoid_: Attribute, param, "property" on its own (confusable with Project)

**Visitor**:
The person or device an Event is attributed to, as seen by Flock.
_Avoid_: User, client

**Bot**:
Traffic from a program rather than a person: crawlers, link previewers, monitors, automated browsers, web pages requested with no user agent, and web pages loaded from a datacenter network. Flock judges a Bot by how its requests arrive, never by what it does on the site, and drops its Events: they are never stored or shown in reports, and only a daily tally of them is kept.
_Avoid_: Spam, invalid traffic, robot

**Bot tally**:
The daily count of Events dropped as Bots, per Environment and reason (a known bot, no user agent, or a datacenter network). It is all Flock keeps of Bot traffic; Project settings shows the last 30 days.
_Avoid_: Bot log, Bot stats, blocked count

**Session**:
A run of Events from one Visitor that ends after 30 minutes without activity.
_Avoid_: Visit

**Session timeline**:
The Events of one Session in the order they happened, oldest first, so you can follow what the Visitor did from the moment they arrived.
_Avoid_: Journey, session replay, clickstream

**Bounce**:
A Session with a single Pageview and no Custom events. The bounce rate is the share of Sessions that are bounces, and the visit duration is the average Engaged time of a Session. A page's bounce rate counts only the Sessions that entered on it.

**Engaged time**:
How long a page was visible in the foreground, added up over every stretch it was looked at. A page's time on page and a Session's visit duration are its Engaged time, so a visit of one page has a real length and a tab left in the background adds nothing.
_Avoid_: Dwell time, time spent, wall time

**Source**:
Where a Session came from as the browser reports it: the referring domain of its first Pageview, or Direct when there is none.
_Avoid_: Referrer (that is the full URL the Source is taken from), channel

**UTM tag**:
A label the author of a link put on it (source, medium, or campaign), read from a Session's first Pageview. It is shown beside the Source and never replaces it.
_Avoid_: UTM parameter, campaign tag

**Tracking mode**:
A per-Project choice of how Visitors are recognised: cookieless (an anonymous ID that resets daily) or persistent (an ID that is stored on the device and can be identified).

**Filter**:
A condition on one top-level Event property (is, is not, contains) that narrows every report to the Events that match. Several Filters combine with AND. Filters choose which Sessions a report covers (those with a matching Event) without changing what a Session is: its entry page, exit page and Source still come from its first or last Pageview, and whether it is a Bounce from all its Events.
_Avoid_: Segment, query

**Identify**:
Linking a persistent Visitor to an ID from the tracked app's own user system. Only possible in persistent Tracking mode. Every device identified with the same ID is one Visitor.

**Reset**:
Forgetting who a device is in persistent Tracking mode, typically when someone logs out of the tracked app. The device's later Events belong to a new anonymous Visitor, and everything it did before stays with the Visitor it was.
_Avoid_: Logout, unidentify

**Visitor name**:
The made-up two-word name, such as "Quiet Heron", that an anonymous persistent Visitor is shown by. It is always the same for the same Visitor. An identified Visitor is shown by their Display name, or their ID if they have none.
_Avoid_: Nickname, alias

**Display name**:
The name the tracked app gives an identified Visitor along with Identify, such as their username, shown in place of their ID. A Visitor has only their latest one. Changing it renames the Visitor and keeps all their history, because the ID is what makes them the same Visitor.
_Avoid_: Username, nickname, label

**Visitor profile**:
Everything one persistent Visitor did in an Environment, over all time: when they were first and last seen, their activity, their Events by name and their Sessions. Not available in cookieless Tracking mode.
_Avoid_: User profile, person

## Integrating

**Integration guide**:
The Instance's one document, written mainly for coding agents, on how to add Flock to a site or app: setting it up, sending Events and collecting Submissions. It is the same for every Project and covers only integrating, never running the Instance.
_Avoid_: Docs (confusable with the API reference), llms.txt

**Project guide**:
The Integration guide with one Project's details filled in: its Environments and their keys, its Tracking mode, its allowed origins and its Forms. It is read through a Guide link.
_Avoid_: Setup prompt (that is the short message pointing to it), project docs

**Guide link**:
A secret, short-lived address for a Project guide, made by a Project owner when they copy the setup prompt. Anyone with it can read the Project guide until it expires a day later; after that, an owner makes a new one.
_Avoid_: Share link, docs URL, token

## Reports

**Annotation**:
A short dated note on a Project, such as "Launched on Hacker News", with an optional description. It is drawn on the charts of the Environments it applies to (all of them unless narrowed), to explain a change later.
_Avoid_: Event, marker, milestone

## Forms

**Form**:
A named set of fields on a Project that sites send data to, such as `subscribers`, `comments` or `guestbook`. Each field has a declared type, and data that doesn't fit is turned away. Changing a field only changes what is accepted from then on: Submissions keep the values they were sent with (ADR 0010).
_Avoid_: Collection, survey, "form" for the HTML element on the site

**Submission**:
One set of values someone sent to a Form, kept in the Environment it was sent to. It is not an Event and never counts in reports, though it may link to the Visitor and Session that sent it. Project owners can delete it, or hide it on a public Form, but nobody edits its values. Renaming a field moves its values to the new name.
_Avoid_: Entry, response, record

**Form visibility**:
Whether a Form is public (anyone can read its visible Submissions, such as comments or a guestbook) or private (only Members can, such as subscribers or feedback).

**Private field**:
A field on a public Form whose values only Members ever see, such as a guestbook signer's email.

**Moderation**:
A public Form's choice of whether new Submissions are held until a Member approves them (the default) or shown immediately. Any Submission can be hidden or deleted by a Member at any time.
_Avoid_: Review, approval queue
