import type { Database } from "./db"
import { generateId } from "./util"

const MAX_CONTENT_BYTES = 10 * 1024 // 10KB

/** Input for sending a direct message. */
export interface SendMessageInput {
  teamId: string
  from: string
  to: string
  content: string
}

/** Input for broadcasting a message. */
export interface BroadcastMessageInput {
  teamId: string
  from: string
  content: string
}

/** A message row from the database. */
export interface MessageRow {
  id: string
  team_id: string
  from_name: string
  to_name: string | null
  content: string
  delivered: number
  time_created: number
}

/**
 * Insert a direct message into team_message. Returns the message ID.
 * Throws if content exceeds 10KB.
 */
export function sendMessage(db: Database, input: SendMessageInput): string {
  const id = insertDirectMessage(db, input)
  if (!id) throw new Error("Unable to store message")
  return id
}

function insertDirectMessage(db: Database, input: SendMessageInput, requestId?: string): string | undefined {
  if (new TextEncoder().encode(input.content).length > MAX_CONTENT_BYTES) {
    throw new Error("Message content exceeds 10KB limit")
  }
  const id = generateId("msg")
  const result = db.run(
    `INSERT INTO team_message (id, team_id, from_name, to_name, content, time_created, request_id)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(team_id, from_name, to_name, request_id) WHERE request_id IS NOT NULL DO NOTHING`,
    [id, input.teamId, input.from, input.to, input.content, Date.now(), requestId ?? null]
  )
  return result.changes ? id : undefined
}

/** The insert wins the right to dispatch. No check-then-send race across worktrees. */
export function queueDirectMessage(
  db: Database, teamId: string, from: string, to: string, requestId: string, text?: string,
): { id: string } | { status: string } {
  if (typeof requestId !== "string" || !/^[a-zA-Z0-9._:-]{1,128}$/.test(requestId)) {
    throw new Error("Invalid request_id")
  }
  if (text !== undefined) {
    const id = insertDirectMessage(db, { teamId, from, to, content: text }, requestId)
    if (id) return { id }
  }

  const row = db.query(
    `SELECT id, content, read, delivered, dispatch_failed FROM team_message
     WHERE team_id = ? AND from_name = ? AND to_name = ? AND request_id = ?`
  ).get(teamId, from, to, requestId) as
    { id: string; content: string; read: number; delivered: number; dispatch_failed: number } | null
  if (!row) throw new Error("No matching message for this request_id.")
  if (text !== undefined && text !== row.content) throw new Error("request_id already used with different text.")
  let state = "queued, delivery unconfirmed"
  if (row.read) state = "read via team_results"
  else if (row.delivered) state = "accepted for delivery"
  else if (row.dispatch_failed) state = "prompt failed, delivery unconfirmed"
  return { status: `Message ${row.id} for ${to}: ${state}. No new dispatch.` }
}

/**
 * Insert a broadcast message (to_name = NULL) into team_message. Returns the message ID.
 * Throws if content exceeds 10KB.
 */
export function broadcastMessage(db: Database, input: BroadcastMessageInput): string {
  if (new TextEncoder().encode(input.content).length > MAX_CONTENT_BYTES) {
    throw new Error("Message content exceeds 10KB limit")
  }
  const id = generateId("msg")
  db.run(
    "INSERT INTO team_message (id, team_id, from_name, to_name, content, delivered, time_created) VALUES (?, ?, ?, NULL, ?, 0, ?)",
    [id, input.teamId, input.from, input.content, Date.now()]
  )
  return id
}

/**
 * Get messages eligible for automatic redelivery. Keyed attempts stay in the inbox
 * because a lost reply cannot prove the transport did not enqueue them. Messages already read via
 * team_results are excluded — re-injecting or re-sending them would duplicate
 * content the recipient has already seen.
 */
export function getUndeliveredMessages(db: Database, teamId: string): MessageRow[] {
  return db.query(
    "SELECT * FROM team_message WHERE team_id = ? AND read = 0 AND delivered = 0 AND request_id IS NULL ORDER BY time_created ASC"
  ).all(teamId) as MessageRow[]
}

/**
 * Mark a message as delivered.
 */
export function markDelivered(db: Database, messageId: string): void {
  db.run("UPDATE team_message SET delivered = 1 WHERE id = ?", [messageId])
}

/**
 * Mark a message as not wake-eligible. Used for follow-up messages from a
 * teammate that already reported completion: they still reach the system
 * prompt and team_results, but must not queue a wake that can land after
 * team_cleanup (#48).
 */
export function suppressMessageWake(db: Database, messageId: string): void {
  db.run("UPDATE team_message SET wake_suppressed = 1 WHERE id = ?", [messageId])
}

/**
 * Check if a teammate has reported completion to the lead.
 * Returns true if the reported_to_lead flag is set on the member.
 */
export function hasReportedCompletion(db: Database, teamId: string, memberName: string): boolean {
  const row = db.query(
    "SELECT reported_to_lead FROM team_member WHERE team_id = ? AND name = ?"
  ).get(teamId, memberName) as { reported_to_lead: number } | null
  return row?.reported_to_lead === 1
}

/** A keyed prompt may already have reached its recipient. As in startup
 * recovery, leave uncertain keyed rows readable without prompting again.
 */
export function countStalePeerMessages(db: Database, teamId: string, recipient: string, before: number): number {
  const row = db.query(
    "SELECT COUNT(*) as c FROM team_message WHERE team_id = ? AND to_name = ? AND read = 0 AND delivered = 0 AND request_id IS NULL AND time_created < ?"
  ).get(teamId, recipient, before) as { c: number }
  return row.c
}
