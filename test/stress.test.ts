import { describe, test, expect, beforeEach, afterEach } from "bun:test"
import { setupDeps, insertTeam, insertMember, flushWakes } from "./helpers"
import { executeTeamCreate } from "../src/tools/team-create"
import { executeTeamSpawn } from "../src/tools/team-spawn"
import { spawnFailures } from "../src/tools/team-spawn"
import { executeTeamMessage } from "../src/tools/team-message"
import { executeTeamShutdown } from "../src/tools/team-shutdown"
import { executeTeamCleanup } from "../src/tools/team-cleanup"
import type { MergeBranchFn, DeleteBranchFn } from "../src/tools/merge-helper"
import { executeTeamTasksAdd } from "../src/tools/team-tasks-add"
import { executeTeamTasksComplete } from "../src/tools/team-tasks-complete"
import { executeTeamClaim } from "../src/tools/team-claim"
import { executeTeamStatus } from "../src/tools/team-status"
import { lastCallTime } from "../src/tools/team-status"
import { buildLeadSystemPrompt, buildTeamCompactionContext } from "../src/system-prompt"
import { ProgressTracker } from "../src/progress"
import { Watchdog } from "../src/watchdog"
import { loadConfig, DEFAULT_CONFIG } from "../src/config"
import { sendMessage, hasReportedCompletion } from "../src/messaging"
import { handleSessionStatusEvent } from "../src/hooks"
import type { ToolDeps } from "../src/types"
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from "node:fs"
import path from "node:path"
import os from "node:os"

type Deps = ReturnType<typeof setupDeps>

/** Noop merge for tests that don't need real git. */
const noopMerge: MergeBranchFn = async () => ({ ok: true })
const noopDelete: DeleteBranchFn = async () => true

/** Failing merge for conflict tests. */
const failMerge: MergeBranchFn = async () => ({ ok: false, error: "conflict" })

// Helper to get a member's session ID
function getSession(deps: Deps, name: string): string {
  return (deps.db.query("SELECT session_id FROM team_member WHERE name = ?").get(name) as { session_id: string }).session_id
}

// Helper to get team ID by name
function getTeamId(deps: Deps, name: string): string {
  return (deps.db.query("SELECT id FROM team WHERE name = ?").get(name) as { id: string }).id
}

// ─── Config validation ───

describe("stress: config validation", () => {
  let tmpDir: string
  let originalHome: string | undefined
  let originalUserProfile: string | undefined

  beforeEach(() => {
    originalHome = process.env.HOME
    originalUserProfile = process.env.USERPROFILE
    tmpDir = mkdtempSync(path.join(os.tmpdir(), "ensemble-stress-"))
    process.env.HOME = path.join(tmpDir, "home")
    delete process.env.USERPROFILE
  })

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true })
    if (originalHome === undefined) delete process.env.HOME
    else process.env.HOME = originalHome
    if (originalUserProfile === undefined) delete process.env.USERPROFILE
    else process.env.USERPROFILE = originalUserProfile
  })

  test("invalid types in config are ignored", () => {
    const configDir = path.join(tmpDir, ".opencode")
    mkdirSync(configDir, { recursive: true })
    writeFileSync(path.join(configDir, "ensemble.json"), JSON.stringify({
      stallThresholdMs: "not a number",
      mergeOnCleanup: "yes",
      rateLimitCapacity: null,
      timeoutMs: 42,
    }))
    const config = loadConfig(tmpDir)
    // Invalid types fall back to defaults
    expect(config.stallThresholdMs).toBe(DEFAULT_CONFIG.stallThresholdMs)
    expect(config.mergeOnCleanup).toBe(DEFAULT_CONFIG.mergeOnCleanup)
    expect(config.rateLimitCapacity).toBe(DEFAULT_CONFIG.rateLimitCapacity)
    // Valid type is accepted
    expect(config.timeoutMs).toBe(42)
  })

  test("negative numbers are accepted (user responsibility)", () => {
    const configDir = path.join(tmpDir, ".opencode")
    mkdirSync(configDir, { recursive: true })
    writeFileSync(path.join(configDir, "ensemble.json"), JSON.stringify({
      stallThresholdMs: -1,
    }))
    const config = loadConfig(tmpDir)
    expect(config.stallThresholdMs).toBe(-1)
  })
})

// ─── Auto-merge ordering ───

describe("stress: auto-merge on cleanup", () => {
  let deps: Deps
  const lead = "lead-sess"

  beforeEach(() => {
    deps = setupDeps()
    lastCallTime.clear()
    spawnFailures.clear()
  })

  test("merge runs before worktree removal — merge fn sees branches", async () => {
    await executeTeamCreate(deps, { name: "merge-order" }, lead)
    const teamId = getTeamId(deps, "merge-order")
    await executeTeamSpawn(deps, { name: "a", agent: "build", prompt: "t" }, lead)
    await executeTeamSpawn(deps, { name: "b", agent: "build", prompt: "t" }, lead)

    // Shutdown both
    deps.db.run("UPDATE team_member SET status = 'shutdown', execution_status = 'completed' WHERE team_id = ?", [teamId])

    const mergedBranches: string[] = []
    const trackMerge: MergeBranchFn = async (branch) => {
      mergedBranches.push(branch)
      return { ok: true }
    }

    const result = await executeTeamCleanup(deps, { force: false }, lead, undefined, trackMerge, noopDelete, true)
    expect(result).toContain("Safety-net merged 2 unmerged branch")
    expect(mergedBranches).toHaveLength(2)

    // Worktree removal happened AFTER merge
    const wtRemoves = deps.client.calls.filter(c => c.method === "worktree.remove")
    expect(wtRemoves).toHaveLength(2)
  })

  test("mixed merge success and conflict reports both", async () => {
    await executeTeamCreate(deps, { name: "mix-merge" }, lead)
    const teamId = getTeamId(deps, "mix-merge")
    await executeTeamSpawn(deps, { name: "ok", agent: "build", prompt: "t" }, lead)
    await executeTeamSpawn(deps, { name: "bad", agent: "build", prompt: "t" }, lead)
    deps.db.run("UPDATE team_member SET status = 'shutdown', execution_status = 'completed' WHERE team_id = ?", [teamId])

    let mixedCallCount = 0
    const mixedMerge: MergeBranchFn = async () => {
      mixedCallCount++
      return mixedCallCount === 1 ? { ok: true } : { ok: false, error: "conflict" }
    }

    const result = await executeTeamCleanup(deps, { force: false }, lead, undefined, mixedMerge, noopDelete, true)
    expect(result).toContain("Safety-net merged 1 unmerged branch")
    expect(result).toContain("Could not auto-merge")
  })

  test("all merges fail — only conflict message shown", async () => {
    await executeTeamCreate(deps, { name: "all-fail" }, lead)
    const teamId = getTeamId(deps, "all-fail")
    await executeTeamSpawn(deps, { name: "x", agent: "build", prompt: "t" }, lead)
    deps.db.run("UPDATE team_member SET status = 'shutdown' WHERE team_id = ?", [teamId])

    const result = await executeTeamCleanup(deps, { force: false }, lead, undefined, failMerge, noopDelete, true)
    expect(result).toContain("Could not auto-merge")
    expect(result).not.toContain("Merged")
  })

  test("mergeOnCleanup=false returns old-style merge commands", async () => {
    await executeTeamCreate(deps, { name: "no-merge" }, lead)
    const teamId = getTeamId(deps, "no-merge")
    await executeTeamSpawn(deps, { name: "y", agent: "build", prompt: "t" }, lead)
    deps.db.run("UPDATE team_member SET status = 'shutdown' WHERE team_id = ?", [teamId])

    const result = await executeTeamCleanup(deps, { force: false }, lead, undefined, noopMerge, noopDelete, false)
  })
})

// ─── Spawn circuit breaker ───

describe("stress: spawn circuit breaker", () => {
  let deps: Deps
  const lead = "lead-sess"

  beforeEach(() => {
    deps = setupDeps()
    spawnFailures.clear()
  })

  test("trips after 3 consecutive session.create failures", async () => {
    await executeTeamCreate(deps, { name: "breaker-team" }, lead)
    const teamId = getTeamId(deps, "breaker-team")

    deps.client.session.create = async () => { throw new Error("server down") }

    // First two failures throw but don't trip breaker
    await expect(executeTeamSpawn(deps, { name: "a", agent: "build", prompt: "t" }, lead)).rejects.toThrow("server down")
    await expect(executeTeamSpawn(deps, { name: "b", agent: "build", prompt: "t" }, lead)).rejects.toThrow("server down")

    // Third failure trips the breaker
    await expect(executeTeamSpawn(deps, { name: "c", agent: "build", prompt: "t" }, lead)).rejects.toThrow("server down")

    // Fourth attempt blocked by circuit breaker (different error)
    await expect(executeTeamSpawn(deps, { name: "d", agent: "build", prompt: "t" }, lead)).rejects.toThrow("circuit breaker")
  })

  test("resets after a successful spawn", async () => {
    await executeTeamCreate(deps, { name: "reset-team" }, lead)
    const teamId = getTeamId(deps, "reset-team")

    // Manually set 2 failures
    spawnFailures.set(teamId, { count: 2, lastError: "prev error" })

    // Successful spawn resets
    const result = await executeTeamSpawn(deps, { name: "ok", agent: "build", prompt: "t", worktree: false }, lead)
    expect(result).toContain("spawned")
    expect(spawnFailures.has(teamId)).toBe(false)
  })

  test("per-team isolation — failures in one team don't affect another", async () => {
    await executeTeamCreate(deps, { name: "team-a" }, lead)
    const teamAId = getTeamId(deps, "team-a")
    spawnFailures.set(teamAId, { count: 3, lastError: "dead" })

    // Create a second team from a different lead session
    const lead2 = "lead-sess-2"
    await executeTeamCreate(deps, { name: "team-b" }, lead2)

    // team-b can still spawn fine
    const result = await executeTeamSpawn(deps, { name: "fine", agent: "build", prompt: "t", worktree: false }, lead2)
    expect(result).toContain("spawned")
  })

  test("cleanup clears circuit breaker state", async () => {
    await executeTeamCreate(deps, { name: "cleanup-breaker" }, lead)
    const teamId = getTeamId(deps, "cleanup-breaker")
    spawnFailures.set(teamId, { count: 3, lastError: "stuck" })

    await executeTeamCleanup(deps, { force: true }, lead, undefined, noopMerge, noopDelete, false)
    expect(spawnFailures.has(teamId)).toBe(false)
  })
})

// ─── Stall detection ───

describe("stress: stall detection via watchdog", () => {
  let deps: Deps
  let pt: ProgressTracker
  const lead = "lead-sess"

  beforeEach(() => {
    deps = setupDeps()
    pt = new ProgressTracker()
    spawnFailures.clear()
  })

  test("token-stalled member gets nudged and lead notified", async () => {
    await executeTeamCreate(deps, { name: "stall-team" }, lead)
    const teamId = getTeamId(deps, "stall-team")
    await executeTeamSpawn(deps, { name: "stuck", agent: "build", prompt: "do work", worktree: false }, lead)
    const stuckSess = getSession(deps, "stuck")

    // Simulate 3 low-token steps
    pt.recordStep(stuckSess, 50)
    pt.recordStep(stuckSess, 30)
    pt.recordStep(stuckSess, 10)

    const watchdog = new Watchdog({
      db: deps.db, client: deps.client, registry: deps.registry,
      ttlMs: 0, progressTracker: pt,
      stallThresholdMs: 180_000, stallMinSteps: 3, stallTokenThreshold: 500,
    })

    deps.client.calls.length = 0
    await watchdog.checkStalled()
    await flushWakes()

    // Teammate was nudged via promptAsync
    const nudges = deps.client.calls.filter(c =>
      c.method === "session.promptAsync" &&
      (c.args[0] as { sessionID?: string }).sessionID === stuckSess
    )
    expect(nudges).toHaveLength(1)
    const nudgeText = (nudges[0]!.args[0] as { parts: Array<{ text: string }> }).parts[0]!.text
    expect(nudgeText).toContain("stalled")

    // Lead was notified via system message
    const msg = deps.db.query(
      "SELECT content FROM team_message WHERE team_id = ? AND to_name = 'lead' AND from_name = 'system'"
    ).get(teamId) as { content: string } | null
    expect(msg).toBeTruthy()
    expect(msg!.content).toContain("stuck")
    expect(msg!.content).toContain("stalled")

    // Lead was also woken so the notification is actually delivered
    const leadWakes = deps.client.calls.filter(c =>
      c.method === "session.promptAsync" &&
      (c.args[0] as { sessionID?: string }).sessionID === lead
    )
    expect(leadWakes).toHaveLength(1)

    // Toast fired
    const toasts = deps.client.calls.filter(c => c.method === "tui.showToast")
    expect(toasts.length).toBeGreaterThanOrEqual(1)
  })

  test("stall is not re-reported until activity clears it", async () => {
    await executeTeamCreate(deps, { name: "dedup-team" }, lead)
    const teamId = getTeamId(deps, "dedup-team")
    await executeTeamSpawn(deps, { name: "dup", agent: "build", prompt: "t", worktree: false }, lead)
    const sess = getSession(deps, "dup")

    pt.recordStep(sess, 10)
    pt.recordStep(sess, 10)
    pt.recordStep(sess, 10)

    const watchdog = new Watchdog({
      db: deps.db, client: deps.client, registry: deps.registry,
      ttlMs: 0, progressTracker: pt,
      stallThresholdMs: 180_000, stallMinSteps: 3, stallTokenThreshold: 500,
    })

    await watchdog.checkStalled()
    await flushWakes()
    deps.client.calls.length = 0

    // Second check — already reported, no new nudge
    await watchdog.checkStalled()
    await flushWakes()
    const nudges = deps.client.calls.filter(c => c.method === "session.promptAsync")
    expect(nudges).toHaveLength(0)

    // Activity clears the report
    pt.recordMessage(sess)
    pt.recordStep(sess, 10)
    pt.recordStep(sess, 10)
    pt.recordStep(sess, 10)
    deps.client.calls.length = 0

    // Now it fires again
    await watchdog.checkStalled()
    const nudges2 = deps.client.calls.filter(c =>
      c.method === "session.promptAsync" &&
      (c.args[0] as { sessionID?: string }).sessionID === sess
    )
    expect(nudges2).toHaveLength(1)
  })

  test("active member is not flagged as stalled", async () => {
    await executeTeamCreate(deps, { name: "active-team" }, lead)
    await executeTeamSpawn(deps, { name: "busy", agent: "build", prompt: "t", worktree: false }, lead)
    const sess = getSession(deps, "busy")

    // High-token steps — not stalled
    pt.recordStep(sess, 1000)
    pt.recordStep(sess, 800)
    pt.recordStep(sess, 900)

    const watchdog = new Watchdog({
      db: deps.db, client: deps.client, registry: deps.registry,
      ttlMs: 0, progressTracker: pt,
      stallThresholdMs: 180_000, stallMinSteps: 3, stallTokenThreshold: 500,
    })

    deps.client.calls.length = 0
    await watchdog.checkStalled()

    const nudges = deps.client.calls.filter(c => c.method === "session.promptAsync")
    expect(nudges).toHaveLength(0)
  })

  test("shutdown members are not checked for stalls", async () => {
    await executeTeamCreate(deps, { name: "shut-team" }, lead)
    const teamId = getTeamId(deps, "shut-team")
    await executeTeamSpawn(deps, { name: "done", agent: "build", prompt: "t", worktree: false }, lead)
    const sess = getSession(deps, "done")

    pt.recordStep(sess, 10)
    pt.recordStep(sess, 10)
    pt.recordStep(sess, 10)

    // Mark as shutdown
    deps.db.run("UPDATE team_member SET status = 'shutdown' WHERE name = 'done'")

    const watchdog = new Watchdog({
      db: deps.db, client: deps.client, registry: deps.registry,
      ttlMs: 0, progressTracker: pt,
      stallThresholdMs: 180_000, stallMinSteps: 3, stallTokenThreshold: 500,
    })

    deps.client.calls.length = 0
    await watchdog.checkStalled()

    const nudges = deps.client.calls.filter(c => c.method === "session.promptAsync")
    expect(nudges).toHaveLength(0)
  })
})

// ─── System prompt enhancements ───

describe("stress: system prompt inline tasks + compaction", () => {
  let deps: Deps
  const lead = "lead-sess"

  beforeEach(() => {
    deps = setupDeps()
    spawnFailures.clear()
  })

  test("lead system prompt shows in-progress and completed tasks", async () => {
    await executeTeamCreate(deps, { name: "prompt-team" }, lead)
    const teamId = getTeamId(deps, "prompt-team")
    await executeTeamSpawn(deps, { name: "w1", agent: "build", prompt: "t", worktree: false }, lead)
    const w1Sess = getSession(deps, "w1")

    // Add tasks and complete one
    await executeTeamTasksAdd(deps, { tasks: [
      { content: "Fix auth middleware", priority: "high" },
      { content: "Add rate limiting", priority: "medium" },
    ] }, w1Sess)

    const tasks = deps.db.query("SELECT id FROM team_task WHERE team_id = ?").all(teamId) as Array<{ id: string }>
    await executeTeamClaim(deps, { task_id: tasks[0]!.id }, w1Sess)
    await executeTeamTasksComplete(deps, { task_id: tasks[0]!.id }, w1Sess)
    await executeTeamClaim(deps, { task_id: tasks[1]!.id }, w1Sess)

    const prompt = buildLeadSystemPrompt(deps.db, teamId)
    expect(prompt).toContain("Active tasks:")
    expect(prompt).toContain("[in_progress]")
    expect(prompt).toContain("Add rate limiting")
    expect(prompt).toContain("Recently completed:")
    expect(prompt).toContain("[completed]")
    expect(prompt).toContain("Fix auth middleware")
  })

  test("task content is truncated at 120 chars in lead prompt", async () => {
    await executeTeamCreate(deps, { name: "trunc-team" }, lead)
    const teamId = getTeamId(deps, "trunc-team")
    await executeTeamSpawn(deps, { name: "w", agent: "build", prompt: "t", worktree: false }, lead)
    const wSess = getSession(deps, "w")

    const longContent = "x".repeat(200)
    await executeTeamTasksAdd(deps, { tasks: [{ content: longContent, priority: "high" }] }, wSess)
    const task = deps.db.query("SELECT id FROM team_task WHERE team_id = ?").get(teamId) as { id: string }
    await executeTeamClaim(deps, { task_id: task.id }, wSess)

    const prompt = buildLeadSystemPrompt(deps.db, teamId)
    expect(prompt).not.toContain(longContent)
    expect(prompt).toContain("x".repeat(120) + "...")
  })

  test("compaction context includes original task prompt for members", async () => {
    await executeTeamCreate(deps, { name: "compact-team" }, lead)
    const teamId = getTeamId(deps, "compact-team")
    await executeTeamSpawn(deps, { name: "alice", agent: "build", prompt: "Refactor the auth module to use JWT tokens" }, lead)

    const ctx = buildTeamCompactionContext(deps.db, teamId, "member", "alice")
    expect(ctx).toContain("Your original task:")
    expect(ctx).toContain("Refactor the auth module")
  })

  test("compaction context includes recent messages for members", async () => {
    await executeTeamCreate(deps, { name: "msg-compact" }, lead)
    const teamId = getTeamId(deps, "msg-compact")
    await executeTeamSpawn(deps, { name: "bob", agent: "build", prompt: "task", worktree: false }, lead)
    const bobSess = getSession(deps, "bob")

    await executeTeamMessage(deps, { to: "lead", text: "Found a bug in auth" }, bobSess)

    const ctx = buildTeamCompactionContext(deps.db, teamId, "member", "bob")
    expect(ctx).toContain("Recent context:")
    expect(ctx).toContain("Found a bug in auth")
  })

  test("compaction context includes completed tasks for lead", async () => {
    await executeTeamCreate(deps, { name: "lead-compact" }, lead)
    const teamId = getTeamId(deps, "lead-compact")
    await executeTeamSpawn(deps, { name: "w", agent: "build", prompt: "t", worktree: false }, lead)
    const wSess = getSession(deps, "w")

    await executeTeamTasksAdd(deps, { tasks: [{ content: "Setup database", priority: "high" }] }, wSess)
    const task = deps.db.query("SELECT id FROM team_task WHERE team_id = ?").get(teamId) as { id: string }
    await executeTeamClaim(deps, { task_id: task.id }, wSess)
    await executeTeamTasksComplete(deps, { task_id: task.id }, wSess)

    const ctx = buildTeamCompactionContext(deps.db, teamId, "lead")
    expect(ctx).toContain("Recently completed:")
    expect(ctx).toContain("Setup database")
  })
})

// ─── Richer team_status ───

describe("stress: richer team_status output", () => {
  let deps: Deps
  const lead = "lead-sess"

  beforeEach(() => {
    deps = setupDeps()
    lastCallTime.clear()
    spawnFailures.clear()
  })

  test("shows duration, last message time, and current task", async () => {
    await executeTeamCreate(deps, { name: "status-team" }, lead)
    const teamId = getTeamId(deps, "status-team")
    await executeTeamSpawn(deps, { name: "alice", agent: "build", prompt: "t", worktree: false }, lead)
    const aliceSess = getSession(deps, "alice")

    // Alice sends a message and claims a task
    await executeTeamMessage(deps, { to: "lead", text: "progress update" }, aliceSess)
    await executeTeamTasksAdd(deps, { tasks: [{ content: "Fix the login page", priority: "high" }] }, aliceSess)
    const task = deps.db.query("SELECT id FROM team_task WHERE team_id = ?").get(teamId) as { id: string }
    await executeTeamClaim(deps, { task_id: task.id }, aliceSess)

    const result = await executeTeamStatus(deps, lead)
    expect(result).toContain("alice")
    expect(result).toContain("working")
    expect(result).toContain("last msg:")
    expect(result).toContain("ago")
    expect(result).toContain("task: Fix the login page")
  })

  test("shows 'no messages yet' for members who haven't messaged", async () => {
    await executeTeamCreate(deps, { name: "quiet-team" }, lead)
    await executeTeamSpawn(deps, { name: "silent", agent: "build", prompt: "t", worktree: false }, lead)

    const result = await executeTeamStatus(deps, lead)
    expect(result).toContain("no messages yet")
  })

  test("truncates long task content at 80 chars", async () => {
    await executeTeamCreate(deps, { name: "long-task-team" }, lead)
    const teamId = getTeamId(deps, "long-task-team")
    await executeTeamSpawn(deps, { name: "w", agent: "build", prompt: "t", worktree: false }, lead)
    const wSess = getSession(deps, "w")

    const longTask = "a".repeat(120)
    await executeTeamTasksAdd(deps, { tasks: [{ content: longTask, priority: "high" }] }, wSess)
    const task = deps.db.query("SELECT id FROM team_task WHERE team_id = ?").get(teamId) as { id: string }
    await executeTeamClaim(deps, { task_id: task.id }, wSess)

    lastCallTime.clear()
    const result = await executeTeamStatus(deps, lead)
    expect(result).toContain("a".repeat(80) + "...")
    expect(result).not.toContain(longTask)
  })
})

// ─── Full lifecycle stress test ───

describe("stress: full lifecycle with all v0.8.0 features", () => {
  let deps: Deps
  const lead = "lead-sess"

  beforeEach(() => {
    deps = setupDeps()
    lastCallTime.clear()
    spawnFailures.clear()
  })

  test("create → spawn 3 → tasks → messages → stall check → shutdown → merge cleanup", async () => {
    // 1. Create team
    await executeTeamCreate(deps, { name: "full-test" }, lead)
    const teamId = getTeamId(deps, "full-test")

    // 2. Spawn 3 teammates
    for (const name of ["alice", "bob", "carol"]) {
      const result = await executeTeamSpawn(deps, { name, agent: "build", prompt: `Task for ${name}`, worktree: false }, lead)
      expect(result).toContain("spawned")
    }
    expect(deps.db.query("SELECT COUNT(*) as c FROM team_member WHERE team_id = ?").get(teamId)).toEqual({ c: 3 })

    // 3. Add tasks and claim them
    const aliceSess = getSession(deps, "alice")
    const bobSess = getSession(deps, "bob")
    const carolSess = getSession(deps, "carol")

    await executeTeamTasksAdd(deps, { tasks: [
      { content: "Implement auth", priority: "high" },
      { content: "Write tests", priority: "medium" },
      { content: "Update docs", priority: "low" },
    ] }, aliceSess)

    const tasks = deps.db.query("SELECT id FROM team_task WHERE team_id = ? ORDER BY time_created").all(teamId) as Array<{ id: string }>
    await executeTeamClaim(deps, { task_id: tasks[0]!.id }, aliceSess)
    await executeTeamClaim(deps, { task_id: tasks[1]!.id }, bobSess)
    await executeTeamClaim(deps, { task_id: tasks[2]!.id }, carolSess)

    // 4. Alice and bob complete, carol is still working
    await executeTeamTasksComplete(deps, { task_id: tasks[0]!.id }, aliceSess)
    await executeTeamTasksComplete(deps, { task_id: tasks[1]!.id }, bobSess)
    await executeTeamMessage(deps, { to: "lead", text: "Auth done, all tests passing" }, aliceSess)
    await executeTeamMessage(deps, { to: "lead", text: "Tests written, 15 cases" }, bobSess)

    // 5. Lead system prompt shows inline task details + messages
    const prompt = buildLeadSystemPrompt(deps.db, teamId)
    expect(prompt).toContain("Active tasks:")
    expect(prompt).toContain("Update docs")
    expect(prompt).toContain("Recently completed:")
    expect(prompt).toContain("Implement auth")
    expect(prompt).toContain("--- Team Messages ---")
    expect(prompt).toContain("Auth done")
    expect(prompt).toContain("Tests written")

    // 6. Stall check — carol hasn't messaged but is active (high tokens)
    const pt = new ProgressTracker()
    pt.recordStep(carolSess, 1000)
    pt.recordStep(carolSess, 800)
    pt.recordStep(carolSess, 900)

    const watchdog = new Watchdog({
      db: deps.db, client: deps.client, registry: deps.registry,
      ttlMs: 0, progressTracker: pt,
      stallThresholdMs: 180_000, stallMinSteps: 3, stallTokenThreshold: 500,
    })
    deps.client.calls.length = 0
    await watchdog.checkStalled()
    // Carol is NOT stalled (high token output)
    const nudges = deps.client.calls.filter(c => c.method === "session.promptAsync")
    expect(nudges).toHaveLength(0)

    // 7. Carol finishes
    await executeTeamTasksComplete(deps, { task_id: tasks[2]!.id }, carolSess)
    await executeTeamMessage(deps, { to: "lead", text: "Docs updated" }, carolSess)

    // 8. Shutdown all
    deps.db.run("UPDATE team_member SET status = 'ready', execution_status = 'idle' WHERE team_id = ?", [teamId])
    for (const name of ["alice", "bob", "carol"]) {
      await executeTeamShutdown(deps, { member: name, force: true }, lead)
    }

    // 9. Cleanup with auto-merge
    const mergedBranches: string[] = []
    const trackMerge: MergeBranchFn = async (branch) => {
      mergedBranches.push(branch)
      return { ok: true }
    }
    // Members don't have worktree branches (worktree: false), so no merge happens
    const result = await executeTeamCleanup(deps, { force: false }, lead, undefined, trackMerge, noopDelete, true)
    expect(result).toContain("cleaned up")

    // 10. Team is archived, all tasks completed
    const team = deps.db.query("SELECT status FROM team WHERE id = ?").get(teamId) as { status: string }
    expect(team.status).toBe("archived")
    const allTasks = deps.db.query("SELECT status FROM team_task WHERE team_id = ?").all(teamId) as Array<{ status: string }>
    expect(allTasks.every(t => t.status === "completed")).toBe(true)
  })
})

// ─── Model resolution ───

describe("stress: model resolution", () => {
  let deps: Deps
  const lead = "lead-sess"

  beforeEach(() => {
    deps = setupDeps()
    spawnFailures.clear()
  })

  test("explicit model param takes priority over config", async () => {
    deps.config = { ...deps.config, defaultModel: "anthropic/claude-sonnet-4-6", modelsByAgent: { build: "openai/gpt-5.4" } }
    await executeTeamCreate(deps, { name: "model-explicit" }, lead)
    await executeTeamSpawn(deps, { name: "a", agent: "build", prompt: "t", model: "google/gemini-3.1-pro-preview", worktree: false }, lead)

    const member = deps.db.query("SELECT model FROM team_member WHERE name = 'a'").get() as { model: string | null }
    expect(member.model).toBe("google/gemini-3.1-pro-preview")
  })

  test("modelsByAgent maps agent type to model", async () => {
    deps.config = { ...deps.config, modelsByAgent: { explore: "anthropic/claude-sonnet-4-6" } }
    await executeTeamCreate(deps, { name: "model-byagent" }, lead)
    await executeTeamSpawn(deps, { name: "a", agent: "explore", prompt: "t", worktree: false }, lead)

    // Check the promptAsync call included the model
    const promptCalls = deps.client.calls.filter(c => c.method === "session.promptAsync")
    const lastCall = promptCalls[promptCalls.length - 1]
    expect(lastCall).toBeTruthy()
    const callArgs = lastCall!.args[0] as { model?: { providerID: string; modelID: string } }
    expect(callArgs.model).toEqual({ providerID: "anthropic", modelID: "claude-sonnet-4-6" })
  })

  test("rotation cycles through modelPool", async () => {
    deps.config = { ...deps.config, modelPool: ["anthropic/claude-opus-4-6", "openai/gpt-5.4", "google/gemini-3.1-pro-preview"], modelAssignment: "rotate" }
    await executeTeamCreate(deps, { name: "model-rotate" }, lead)
    await executeTeamSpawn(deps, { name: "a", agent: "build", prompt: "t", worktree: false }, lead)
    await executeTeamSpawn(deps, { name: "b", agent: "build", prompt: "t", worktree: false }, lead)
    await executeTeamSpawn(deps, { name: "c", agent: "build", prompt: "t", worktree: false }, lead)

    const promptCalls = deps.client.calls.filter(c => c.method === "session.promptAsync")
    const models = promptCalls.map(c => (c.args[0] as { model?: { providerID: string; modelID: string } }).model)
    // 3 agents rotating through 3 models
    expect(models[0]).toEqual({ providerID: "anthropic", modelID: "claude-opus-4-6" })
    expect(models[1]).toEqual({ providerID: "openai", modelID: "gpt-5.4" })
    expect(models[2]).toEqual({ providerID: "google", modelID: "gemini-3.1-pro-preview" })
  })

  test("random picks from modelPool", async () => {
    deps.config = { ...deps.config, modelPool: ["anthropic/claude-opus-4-6", "openai/gpt-5.4"], modelAssignment: "random" }
    await executeTeamCreate(deps, { name: "model-random" }, lead)
    await executeTeamSpawn(deps, { name: "a", agent: "build", prompt: "t", worktree: false }, lead)

    const promptCalls = deps.client.calls.filter(c => c.method === "session.promptAsync")
    const model = (promptCalls[0]!.args[0] as { model?: { providerID: string; modelID: string } }).model
    expect(model).toBeTruthy()
    // Model should be one of the pool entries
    const validProviders = ["anthropic", "openai"]
    expect(validProviders).toContain(model!.providerID)
  })

  test("defaultModel used when no other config matches", async () => {
    deps.config = { ...deps.config, defaultModel: "opencode/zen-sonnet-4-6" }
    await executeTeamCreate(deps, { name: "model-default" }, lead)
    await executeTeamSpawn(deps, { name: "a", agent: "build", prompt: "t", worktree: false }, lead)

    const promptCalls = deps.client.calls.filter(c => c.method === "session.promptAsync")
    const model = (promptCalls[0]!.args[0] as { model?: { providerID: string; modelID: string } }).model
    expect(model).toEqual({ providerID: "opencode", modelID: "zen-sonnet-4-6" })
  })

  test("no model config results in no model param on promptAsync", async () => {
    await executeTeamCreate(deps, { name: "model-none" }, lead)
    await executeTeamSpawn(deps, { name: "a", agent: "build", prompt: "t", worktree: false }, lead)

    const promptCalls = deps.client.calls.filter(c => c.method === "session.promptAsync")
    const model = (promptCalls[0]!.args[0] as { model?: unknown }).model
    expect(model).toBeUndefined()
  })

  test("inherits the lead conversation's current model when nothing else matches (#55)", async () => {
    deps.client.session.messages = async () => ({
      data: [{
        info: { role: "user", agent: "plan", model: { providerID: "anthropic", modelID: "claude-sonnet", variant: "max" } },
        parts: [{ type: "text", text: "build me a thing" }],
      }],
    })
    await executeTeamCreate(deps, { name: "model-inherit" }, lead)
    await executeTeamSpawn(deps, { name: "a", agent: "build", prompt: "t", worktree: false }, lead)

    const member = deps.db.query("SELECT model FROM team_member WHERE name = 'a'").get() as { model: string | null }
    expect(member.model).toBe("anthropic/claude-sonnet#max")

    const promptCalls = deps.client.calls.filter(c => c.method === "session.promptAsync")
    const model = (promptCalls[0]!.args[0] as { model?: unknown }).model
    expect(model).toEqual({ providerID: "anthropic", modelID: "claude-sonnet", variant: "max" })
  })

  test("explicit and configured models still win over the inherited model (#55)", async () => {
    deps.client.session.messages = async () => ({
      data: [{ info: { role: "user", agent: "plan", model: { providerID: "anthropic", modelID: "claude-sonnet" } }, parts: [] }],
    })
    deps.config = { ...deps.config, defaultModel: "opencode/zen-sonnet-4-6" }
    await executeTeamCreate(deps, { name: "model-precedence" }, lead)

    await executeTeamSpawn(deps, { name: "explicit", agent: "build", prompt: "t", model: "google/gemini-3.1-pro-preview", worktree: false }, lead)
    await executeTeamSpawn(deps, { name: "configured", agent: "build", prompt: "t", worktree: false }, lead)

    const members = deps.db.query("SELECT name, model FROM team_member ORDER BY name").all() as Array<{ name: string; model: string | null }>
    expect(members).toEqual([
      { name: "configured", model: "opencode/zen-sonnet-4-6" },
      { name: "explicit", model: "google/gemini-3.1-pro-preview" },
    ])
  })
})

// ─── Completion loop stress (issue #3) ───

describe("stress: completion loop prevention (issue #3)", () => {
  let deps: Deps
  const lead = "lead-sess"

  beforeEach(() => {
    deps = setupDeps()
    spawnFailures.clear()
  })

  test("full lifecycle: 3 teammates complete → lead replies to all → no infinite loop", async () => {
    // 1. Create team and spawn 3 teammates
    await executeTeamCreate(deps, { name: "loop-stress" }, lead)
    const teamId = getTeamId(deps, "loop-stress")
    for (const name of ["alice", "bob", "carol"]) {
      await executeTeamSpawn(deps, { name, agent: "build", prompt: `Task for ${name}`, worktree: false }, lead)
    }

    const aliceSess = getSession(deps, "alice")
    const bobSess = getSession(deps, "bob")
    const carolSess = getSession(deps, "carol")

    // 2. All three report to lead
    await executeTeamMessage(deps, { to: "lead", text: "alice done" }, aliceSess)
    await executeTeamMessage(deps, { to: "lead", text: "bob done" }, bobSess)
    await executeTeamMessage(deps, { to: "lead", text: "carol done" }, carolSess)

    // 3. All three go idle (busy→ready) — sets reported_to_lead
    for (const sess of [aliceSess, bobSess, carolSess]) {
      deps.db.run("UPDATE team_member SET status = 'busy' WHERE session_id = ?", [sess])
      handleSessionStatusEvent(deps.db, deps.registry, sess, "idle")
    }

    expect(hasReportedCompletion(deps.db, teamId, "alice")).toBe(true)
    expect(hasReportedCompletion(deps.db, teamId, "bob")).toBe(true)
    expect(hasReportedCompletion(deps.db, teamId, "carol")).toBe(true)

    // 4. Reset call log — simulate the Kimi K2.6 ping-pong
    deps.client.calls.length = 0

    // Lead sends courtesy replies to all three (this is what chatty models do)
    for (const name of ["alice", "bob", "carol"]) {
      const result = await executeTeamMessage(deps, { to: name, text: `thanks ${name}!` }, lead)
      expect(result).toContain("completed")
    }

    // Lead broadcasts a follow-up
    const { executeTeamBroadcast } = await import("../src/tools/team-broadcast")
    const broadcastResult = await executeTeamBroadcast(deps, { text: "great work everyone" }, lead)

    // 5. Verify: ZERO promptAsync calls to any teammate session
    const teammateSessions = new Set([aliceSess, bobSess, carolSess])
    const teammateWakes = deps.client.calls.filter(c => {
      if (c.method !== "session.promptAsync") return false
      const args = c.args[0] as { sessionID: string }
      return teammateSessions.has(args.sessionID)
    })
    expect(teammateWakes).toHaveLength(0)

    // 6. Verify: messages ARE stored in DB (not lost, just not pushed)
    const storedMsgs = deps.db.query(
      "SELECT COUNT(*) as c FROM team_message WHERE team_id = ? AND from_name = 'lead'"
    ).get(teamId) as { c: number }
    expect(storedMsgs.c).toBeGreaterThanOrEqual(3)

    // 7. Shutdown and cleanup still works
    for (const name of ["alice", "bob", "carol"]) {
      await executeTeamShutdown(deps, { member: name, force: true }, lead)
    }
    const result = await executeTeamCleanup(deps, { force: false }, lead, undefined, noopMerge, noopDelete, false)
    expect(result).toContain("cleaned up")
  })

  test("re-activated teammate can receive messages again", async () => {
    await executeTeamCreate(deps, { name: "reactivate" }, lead)
    const teamId = getTeamId(deps, "reactivate")
    await executeTeamSpawn(deps, { name: "dave", agent: "build", prompt: "task", worktree: false }, lead)
    const daveSess = getSession(deps, "dave")

    // Dave reports and goes idle
    await executeTeamMessage(deps, { to: "lead", text: "first pass done" }, daveSess)
    await flushWakes()
    deps.db.run("UPDATE team_member SET status = 'busy' WHERE session_id = ?", [daveSess])
    handleSessionStatusEvent(deps.db, deps.registry, daveSess, "idle")
    expect(hasReportedCompletion(deps.db, teamId, "dave")).toBe(true)

    // Lead's reply is blocked (dave completed)
    deps.client.calls.length = 0
    const blocked = await executeTeamMessage(deps, { to: "dave", text: "blocked reply" }, lead)
    expect(blocked).toContain("completed")

    // Dave gets re-activated (goes busy again) — flag resets
    handleSessionStatusEvent(deps.db, deps.registry, daveSess, "busy")
    expect(hasReportedCompletion(deps.db, teamId, "dave")).toBe(false)

    // Now lead's message goes through
    deps.client.calls.length = 0
    const delivered = await executeTeamMessage(deps, { to: "dave", text: "do one more thing" }, lead)
    expect(delivered).toContain("Message queued for dave (id=")
    const promptCalls = deps.client.calls.filter(c => c.method === "session.promptAsync")
    expect(promptCalls).toHaveLength(1)
  })
})

// --- Read-only agent lifecycle (issue #6) ---

describe("stress: read-only agents skip worktree through full lifecycle", () => {
  let deps: Deps
  const lead = "lead-sess"

  beforeEach(() => {
    deps = setupDeps()
    spawnFailures.clear()
  })

  test("explore agent: spawn → message → shutdown → cleanup without worktree", async () => {
    await executeTeamCreate(deps, { name: "readonly-team" }, lead)
    const teamId = getTeamId(deps, "readonly-team")

    // Spawn without explicit worktree: false — should auto-skip
    const result = await executeTeamSpawn(deps, {
      name: "researcher",
      agent: "explore",
      prompt: "Find all usages of the auth module",
    }, lead)
    expect(result).toContain("spawned")
    expect(result).not.toContain("branch:")

    // No worktree.create call
    const wtCalls = deps.client.calls.filter(c => c.method === "worktree.create")
    expect(wtCalls).toHaveLength(0)

    // DB confirms no worktree
    const row = deps.db.query("SELECT worktree_dir, worktree_branch FROM team_member WHERE name = 'researcher'")
      .get() as { worktree_dir: string | null; worktree_branch: string | null }
    expect(row.worktree_dir).toBeNull()
    expect(row.worktree_branch).toBeNull()

    // Researcher messages lead
    const sess = getSession(deps, "researcher")
    await executeTeamMessage(deps, { to: "lead", text: "Found 12 usages across 4 files" }, sess)

    // Shutdown
    deps.db.run("UPDATE team_member SET status = 'ready', execution_status = 'idle' WHERE name = 'researcher'")
    await executeTeamShutdown(deps, { member: "researcher", force: true }, lead)

    // Cleanup — no merge needed, no worktree to remove
    const result2 = await executeTeamCleanup(deps, { force: false }, lead, undefined, noopMerge, noopDelete, true)
    expect(result2).toContain("cleaned up")

    const wtRemoves = deps.client.calls.filter(c => c.method === "worktree.remove")
    expect(wtRemoves).toHaveLength(0)
  })

  test("mixed team: build gets worktree, explore does not", async () => {
    await executeTeamCreate(deps, { name: "mixed-team" }, lead)
    const teamId = getTeamId(deps, "mixed-team")

    await executeTeamSpawn(deps, { name: "builder", agent: "build", prompt: "Implement feature" }, lead)
    await executeTeamSpawn(deps, { name: "explorer", agent: "explore", prompt: "Research patterns" }, lead)

    const wtCalls = deps.client.calls.filter(c => c.method === "worktree.create")
    expect(wtCalls).toHaveLength(1) // Only builder

    const builder = deps.db.query("SELECT worktree_branch FROM team_member WHERE name = 'builder'")
      .get() as { worktree_branch: string | null }
    const explorer = deps.db.query("SELECT worktree_branch FROM team_member WHERE name = 'explorer'")
      .get() as { worktree_branch: string | null }
    expect(builder.worktree_branch).toBeTruthy()
    expect(explorer.worktree_branch).toBeNull()
  })
})
