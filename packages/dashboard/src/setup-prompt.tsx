// The Setup prompt section of a Project's Settings, for owners: Copy setup prompt puts a short
// message on the clipboard that points a coding agent at the Project guide through a Guide link
// (GLOSSARY.md, ADR 0007). The section shows whether that link is live, lets the owner Revoke it,
// and says when it went down.
import type { GuideLink, GuideLinkState, Project } from "@flock/shared"
import { DateTime } from "effect"
import { useState } from "react"
import { request } from "./api.ts"
import { formatTimeAgo, formatTimeLeft } from "./format.ts"
import { useAction, useNow } from "./ui.tsx"
import { usePoll } from "./use-poll.ts"

const expiry = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" })

/** The message an owner hands their coding agent, with the expiry in the owner's local time. */
export const setupPrompt = (link: GuideLink) =>
  `Set up Flock analytics in this project by following the guide at ${link.url}. ` +
  `The link expires on ${expiry.format(DateTime.toDate(link.expiresAt))}, so read it now and don't save it in the repo.`

/**
 * Copies `text`. The Clipboard API exists only on secure origins (https or localhost), so a
 * dashboard on plain http falls back to the old copy command. Resolves to whether it worked.
 */
const copy = async (text: string) => {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    const area = document.body.appendChild(document.createElement("textarea"))
    area.value = text
    area.select()
    try {
      return document.execCommand("copy")
    } catch {
      return false
    } finally {
      area.remove()
    }
  }
}

/** Why agents can't read the guide, or nothing when the Project never had a link. */
const downMessage = (state: Extract<GuideLinkState, { live: null }>, now: number) => {
  const [verb, at] = state.lastRevokedAt !== null
    ? ["was revoked", state.lastRevokedAt]
    : state.lastExpiredAt !== null
    ? ["expired", state.lastExpiredAt]
    : [null, null]
  if (verb === null) return null
  return `The guide link ${verb} ${formatTimeAgo(now - DateTime.toEpochMillis(at))}. Agents can't read it.`
}

/** Hidden from viewers, who can't read the Project guide. */
export const SetupPrompt = ({ project }: { project: Project }) =>
  project.role === "owner" ? <OwnerSetupPrompt project={project} /> : null

const OwnerSetupPrompt = ({ project }: { project: Project }) => {
  const projectId = project.id
  const { data: state, reload } = usePoll(() => request((api) => api.guideLinks.state({ params: { projectId } })), [projectId], 60_000)
  const now = useNow(60_000)
  const action = useAction()
  /** Set when copying failed, so the owner can copy the prompt by hand. */
  const [uncopied, setUncopied] = useState<string>()
  const [copied, setCopied] = useState(false)

  const copyPrompt = () =>
    action.run(async () => {
      const link = await request((api) => api.guideLinks.getOrCreate({ params: { projectId } }))
      const prompt = setupPrompt(link)
      const ok = await copy(prompt)
      setCopied(ok)
      setUncopied(ok ? undefined : prompt)
      await reload()
    })

  const revoke = () =>
    action.run(async () => {
      await request((api) => api.guideLinks.revoke({ params: { projectId } }))
      setCopied(false)
      setUncopied(undefined)
      await reload()
    })

  const live = state?.live ?? null
  const down = state && state.live === null ? downMessage(state, now) : null
  return (
    <section className="settings-section" data-testid="setup-prompt">
      <h2>Setup prompt</h2>
      <p className="dim">
        Hand a coding agent everything it needs to add Flock to a site or app: the prompt links to this Project's guide, with its
        keys, allowed origins and Tracking mode. Anyone with the link can read the guide until it expires, a day after it was made.
      </p>
      {live && <p>Guide link live, expires in {formatTimeLeft(DateTime.toEpochMillis(live.expiresAt) - now)}.</p>}
      {down && <p className="warning">{down}</p>}
      <div className="actions">
        <button type="button" className="btn" disabled={action.busy} onClick={() => void copyPrompt()}>
          Copy setup prompt
        </button>
        {live && (
          <button type="button" className="btn btn-danger" disabled={action.busy} onClick={() => void revoke()}>
            Revoke
          </button>
        )}
        {copied && <span className="dim" role="status">Copied</span>}
      </div>
      {uncopied && (
        <>
          <p className="dim">Couldn't copy it. Copy the prompt yourself:</p>
          <pre className="snippet wrap">{uncopied}</pre>
        </>
      )}
      {action.alert}
    </section>
  )
}
