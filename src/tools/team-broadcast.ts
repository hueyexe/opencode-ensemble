import type { ToolDeps } from "../types"
import { requireTeamMember } from "./shared"
import { broadcastMessage, markDelivered, hasReportedCompletion } from "../messaging"
import { getMemberModel, getSessionSelection } from "../member-model"
import { log } from "../log"

/**
 * Execute the team_broadcast tool. Sends a message to all team members + lead (excluding sender).
 */
export async function executeTeamBroadcast(
  deps: ToolDeps,
  args: { text: string },
  sessionId: string,
): Promise<string> {
  const teamInfo = requireTeamMember(deps, sessionId)

  const senderName = teamInfo.role === "lead" ? "lead" : (teamInfo.memberName ?? "unknown")

  const msgId = broadcastMessage(deps.db, {
    teamId: teamInfo.teamId,
    from: senderName,
    content: args.text,
  })

  // Collect all recipient session IDs (excluding sender)
  const recipients: Array<{ name: string; sessionId: string }> = []

  // Add lead if sender is not lead. Resolve from the DB fresh: the team may
  // have been archived since requireTeamMember() ran.
  let leadSelection: Awaited<ReturnType<typeof getSessionSelection>> = {}
  if (teamInfo.role !== "lead") {
    const leadSession = deps.db.query("SELECT lead_session_id FROM team WHERE id = ? AND status = 'active'")
      .get(teamInfo.teamId) as { lead_session_id: string } | null
    if (leadSession?.lead_session_id) {
      recipients.push({ name: "lead", sessionId: leadSession.lead_session_id })
      // V1 broadcasts are normal user turns; preserve the lead's agent/model (#37).
      if (!deps.client.agent) {
        leadSelection = await getSessionSelection(deps.client, leadSession.lead_session_id).catch(() => ({}))
      }
    }
  }

  // Add all members except sender
  const members = deps.registry.listByTeam(teamInfo.teamId)
  for (const member of members) {
    if (member.sessionId !== sessionId) {
      recipients.push({ name: member.memberName, sessionId: member.sessionId })
    }
  }

  // Fire-and-forget: deliver to all recipients. Message is already persisted in DB.
  // Skip completed teammates to prevent re-waking them (issue #3).
  let delivered = 0
  let skipped = 0
  for (const recipient of recipients) {
    if (recipient.name !== "lead" && hasReportedCompletion(deps.db, teamInfo.teamId, recipient.name)) {
      skipped++
      continue
    }
    if (recipient.name === "lead") {
      const active = deps.db.query("SELECT 1 FROM team WHERE id = ? AND status = 'active'").get(teamInfo.teamId)
      if (!active) {
        skipped++
        continue
      }
    }
    // A model-only reassignment takes effect on the next turn, including a broadcast.
    const model = recipient.name === "lead"
      ? leadSelection.model
      : getMemberModel(deps.db, teamInfo.teamId, recipient.name)
    deps.client.session.promptAsync({
      sessionID: recipient.sessionId,
      parts: [{ type: "text", text: `[Team broadcast from ${senderName}]: ${args.text}` }],
      ...(recipient.name === "lead" && leadSelection.agent ? { agent: leadSelection.agent } : {}),
      ...(model ? { model } : {}),
    }).then(() => {
      delivered++
      if (delivered === 1) markDelivered(deps.db, msgId)
    }).catch((err) => {
      log(`team_broadcast:deliver:failed to=${recipient.name} err=${err instanceof Error ? err.message : String(err)}`)
    })
  }

  const sent = recipients.length - skipped
  return `Broadcast sent to ${sent} recipient${sent !== 1 ? "s" : ""}.`
}
