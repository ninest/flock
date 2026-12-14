# Bots are judged by how a request arrives, and dropped

Flock wants its numbers to count people. Compared against GoatCounter on the same site, it counted about 12 times as many US visitors. That traffic carried ordinary Chrome and Safari user agents or none at all, and had little or no Engaged time. So Flock treats a request as a Bot when any of these hold:

- its user agent matches a known bot or automated browser, or the browser script finds it is automated;
- it comes from a web page (it has an Origin header) but has no user agent;
- it comes from a web page and its IP belongs to a datacenter network (a hosting provider's).

Datacenter networks are found by network owner (ASN). DB-IP's free ASN Lite database is bundled and downloaded at build time, like the country database (ADR 0003). A list in code names the datacenter networks' ASNs. Google's main network is on the list because Googlebot renders JavaScript. Cloudflare and Apple are deliberately left off so that iCloud Private Relay and WARP users still count. As with the country lookup, the IP is used and then dropped.

Bot Events are dropped at Ingest, never stored. Flock keeps only a daily count per Environment and reason, which Project settings shows for the last 30 days. Filtering is always on, with no Project or Instance switch.

## Considered Options

- **Judge Bots by behaviour** (no Engaged time, a page every two seconds, very long Sessions): rejected for now. A person who leaves within a second also has no Engaged time, so this would cut real Bounces. It can be revisited with data once the request-based rules have run for a while.
- **Store Bot Events flagged, and hide them from reports**: rejected. Every query would need the filter and the database would keep the junk. The daily count is enough to see how much is filtered and to notice a flood.
- **A community list of datacenter IP ranges** instead of network owners: rejected. Its source and licence are unclear, and Flock couldn't choose which networks to allow.

## Consequences

People who browse through a VPN or proxy hosted at one of the listed providers are not counted. Server-sent Events have no Origin header, so they are unaffected by the user-agent and network rules even when they come from a datacenter.
