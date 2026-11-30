# Project guides are read through secret links that expire after a day

A Project guide is written for coding agents, and agents can't sign in to the dashboard. It is served without authentication from a secret, unguessable Guide link that a Project owner makes by copying the setup prompt. The link expires 24 hours after it was made and can be revoked sooner. A Project has at most one live link. The guide shows dev keys, Environment names and the fields of private Forms. None of that is a secret on its own, since public keys ship in pages and every Form still needs an allowed Origin, but having it leak would be annoying. A link that dies within a day limits the leak to a day, and asks for nothing the agent doesn't already have.

## Considered Options

- **API tokens that the agent sends with each fetch**: rejected for now. Flock has no API tokens, and an agent would need the token handed to it separately. The token would then live in the agent's environment far longer than a day.
- **A permanent link that owners rotate by hand**: rejected. Links get pasted into chats and agent notes and are never rotated, so a leak would last forever.
- **A URL keyed by the production public key**: rejected. That key is in every page's source, so anyone visiting the site could read the guide.
