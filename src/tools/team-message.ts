import type { ToolDeps } from "../types"
import { resolveRecipientSession } from "../types"
import { requireTeamMember } from "./shared"
import { sendMessage, queueDirectMessage, markDelivered, hasReportedCompletion, suppressMessageWake } from "../messaging"
import { parseModelId, getMemberModel } from "../member-model"
import { wakeLeadIfPending } from "../wake"
import { log } from "../log"

/**
 * Execute the team_message tool. Sends a direct message to a teammate or lead.
 * Optionally approves or rejects a teammate's plan (lead only).
 * Optionally forces delivery to a teammate who already reported completion (lead only) —
 * see the `force` guard below.
 * Optionally updates a teammate's model in-place (lead only) via the `model`
 * param — see #26. When `model` is set, `text` is optional: if omitted, the
 * model is updated without delivering a message.
 */
export async function executeTeamMessage(
  deps: ToolDeps,
  args: { to: string; request_id?: string; text?: string; approve?: boolean; reject?: string; force?: boolean; model?: string },
  sessionId: string,
): Promise<string> {
  const teamInfo = requireTeamMember(deps, sessionId)

  if (args.force && teamInfo.role !== "lead") {
    throw new Error("Only the lead can force-deliver a message to a completed teammate.")
  }

  const senderName = teamInfo.role === "lead" ? "lead" : (teamInfo.memberName ?? "unknown")

  // Both hosts count the persisted message once. Status lookups and
  // idempotent retries return below without touching the watchdog.
  function recordActivity() {
    deps.progressTracker.recordMessage(sessionId)
    if (args.to !== "lead") deps.progressTracker.recordPeerMessage(sessionId)
  }

  const requestId = args.request_id
  let queuedId: string | undefined
  if (requestId !== undefined) {
    if (args.approve || args.reject || args.model || args.force) {
      throw new Error("request_id is only supported for plain messages.")
    }
    const queued = queueDirectMessage(deps.db, teamInfo.teamId, senderName, args.to, requestId, args.text)
    if ("status" in queued) return queued.status
    queuedId = queued.id
  }

  // In-place model update (lead only). Handled before recipient session
  // resolution so it works even when the member is idle/not in the registry,
  // and rejects terminal members explicitly. See #26.
  if (args.model !== undefined) {
    if (teamInfo.role !== "lead") throw new Error("Only the lead can update a teammate's model.")
    const parsed = parseModelId(args.model)
    if (!parsed) throw new Error(`Invalid model "${args.model}" — expected "provider/model" format (e.g. "anthropic/claude-sonnet").`)
    const member = deps.db.query("SELECT status FROM team_member WHERE team_id = ? AND name = ?")
      .get(teamInfo.teamId, args.to) as { status: string } | null
    if (!member) throw new Error(`Teammate "${args.to}" not found in team "${teamInfo.teamName}".`)
    if (member.status === "shutdown" || member.status === "error") {
      throw new Error(`Teammate "${args.to}" is shut down — spawn a new teammate instead of updating the model.`)
    }
    deps.db.run(
      "UPDATE team_member SET model = ?, time_updated = ? WHERE team_id = ? AND name = ?",
      [args.model, Date.now(), teamInfo.teamId, args.to],
    )
    log(`team_message:model-update to=${args.to} model=${args.model}`)

    // If there's no accompanying message, we're done — the new model applies
    // on the teammate's next natural delivery.
    if (!args.text) {
      recordActivity()
      return `Updated ${args.to}'s model to ${args.model}. It applies on their next turn.`
    }
  }

  if (args.text === undefined) {
    throw new Error("team_message requires either 'text' or 'model'.")
  }
  const text = args.text

  const recipientSessionId = resolveRecipientSession(deps.db, deps.registry, teamInfo.teamId, args.to)

  // If recipient not found, store the message for later delivery (they may not be spawned yet)
  // Reject approve/reject flags for unspawned recipients — plan approval requires the member to exist
  if (!recipientSessionId && args.to !== "lead") {
    if (args.approve || args.reject) {
      throw new Error(`Cannot approve/reject plan for "${args.to}" — they haven't been spawned yet.`)
    }
    const id = queuedId ?? sendMessage(deps.db, {
      teamId: teamInfo.teamId,
      from: senderName,
      to: args.to,
      content: text,
    })
    recordActivity()
    log(`team_message:queued from=${senderName} to=${args.to} (recipient not yet spawned)`)
    return `Message queued for ${args.to} — they haven't been spawned yet. Stored as ${id} for team_results.`
  }
  if (!recipientSessionId) throw new Error(`Recipient "${args.to}" not found in team "${teamInfo.teamName}"`)

  // Handle plan approval/rejection
  let messageText = text
  if (args.approve || args.reject) {
    if (args.approve && args.reject) {
      throw new Error("Cannot both approve and reject a plan.")
    }
    if (teamInfo.role !== "lead") {
      throw new Error("Only the lead can approve or reject plans.")
    }
    const recipient = deps.db.query(
      "SELECT plan_approval FROM team_member WHERE team_id = ? AND name = ?"
    ).get(teamInfo.teamId, args.to) as { plan_approval: string } | null
    if (!recipient || recipient.plan_approval !== "pending") {
      throw new Error(`Recipient "${args.to}" is not in plan approval mode (plan_approval is not pending).`)
    }
    if (args.approve) {
      deps.db.run(
        "UPDATE team_member SET plan_approval = 'approved', time_updated = ? WHERE team_id = ? AND name = ?",
        [Date.now(), teamInfo.teamId, args.to]
      )
      messageText = `[Plan Approved] ${args.text}`
    } else {
      deps.db.run(
        "UPDATE team_member SET plan_approval = 'rejected', time_updated = ? WHERE team_id = ? AND name = ?",
        [Date.now(), teamInfo.teamId, args.to]
      )
      messageText = `[Plan Rejected: ${args.reject}] ${args.text}`
    }
  }

  const msgId = queuedId ?? sendMessage(deps.db, {
    teamId: teamInfo.teamId,
    from: senderName,
    to: args.to,
    content: messageText,
  })

  recordActivity()
  const isToLead = args.to === "lead"

  // Lead-bound messages: store in DB, then wake the lead with a minimal promptAsync.
  // The system prompt transform delivers the actual message content on the lead's next turn.
  // This runs in the teammate's worktree instance — the event hook can't wake the lead
  // because session.idle events are scoped per-instance.
  if (isToLead) {
    // A teammate that is already shutting down often sends a final
    // acknowledgement. Waking the lead for it can land after team_cleanup and
    // produce an empty "team is gone" turn (#48). Persist the message, but let
    // the lead read it through the normal system-prompt path instead.
    const senderStatus = teamInfo.role === "lead"
      ? "lead"
      : (deps.db.query("SELECT status FROM team_member WHERE team_id = ? AND name = ?")
          .get(teamInfo.teamId, senderName) as { status: string } | null)?.status
    const alreadyReported = teamInfo.role !== "lead" && hasReportedCompletion(deps.db, teamInfo.teamId, senderName)
    if (senderStatus === "shutdown_requested" || senderStatus === "shutdown" || alreadyReported) {
      // Keep it out of the wake-eligibility count too: the idle backstop must
      // not queue a wake for this message after the lead has moved on (#48).
      suppressMessageWake(deps.db, msgId)
      log(`team_message:wake-lead:skip-followup from=${senderName} status=${senderStatus} reported=${alreadyReported}`)
      return `Message queued for ${args.to} (id=${msgId}).`
    }

    log(`team_message:wake-lead from=${senderName} recipientSession=${recipientSessionId}`)
    // Coalesced, guarded wake: skips when the team is gone or the lead has
    // already drained the inbox, and never queues behind a busy lead (#48, #57).
    wakeLeadIfPending(deps.client, deps.db, teamInfo.teamId).catch((err) => {
      log(`team_message:wake-lead:failed from=${senderName} err=${err instanceof Error ? err.message : String(err)}`)
    })
    return `Message queued for ${args.to} (id=${msgId}).`
  }

  // Guard: skip promptAsync delivery to teammates who have already reported completion (issue #3),
  // unless the lead explicitly forces it. Forcing wakes the session; the natural busy transition
  // (handleSessionStatusEvent) resets the completion flag when the teammate next goes idle, the
  // same reset that already happens for a normal re-activation — this just gives the lead a way
  // to trigger it deliberately instead of it being unreachable once the guard is set.
  if (hasReportedCompletion(deps.db, teamInfo.teamId, args.to) && !args.force) {
    return `Message stored for ${args.to} (teammate has completed their task — message will not wake them). Pass force:true to re-activate them.`
  }

  // Keep the tool nonblocking even when the transport never settles.
  const recipientModel = getMemberModel(deps.db, teamInfo.teamId, args.to)
  const dispatch = async () => {
    try {
      const result = await deps.client.session.promptAsync({
        sessionID: recipientSessionId,
        parts: [{ type: "text", text: `[Team message from ${senderName}]: ${messageText}` }],
        ...(recipientModel ? { model: recipientModel } : {}),
      })
      if (result && typeof result === "object") {
        if ("error" in result && result.error) throw result.error
        if ("success" in result && result.success === false) throw new Error("Prompt rejected")
        if ("data" in result && result.data && typeof result.data === "object"
          && "error" in result.data && result.data.error) throw result.data.error
      }
    } catch {
      deps.db.run("UPDATE team_message SET dispatch_failed = 1 WHERE id = ?", [msgId])
      log(`team_message:deliver:failed to=${args.to} id=${msgId}`)
      return
    }
    markDelivered(deps.db, msgId)
  }
  dispatch().catch(() => log(`team_message:receipt:failed id=${msgId}`))
  return `Message queued for ${args.to} (id=${msgId}).`
}
