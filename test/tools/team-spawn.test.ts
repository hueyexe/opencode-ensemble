import { executeTeamTasksComplete } from "../../src/tools/team-tasks-complete"
import { executeTeamShutdown } from "../../src/tools/team-shutdown"
import { describe, test, expect, beforeEach, afterEach } from "bun:test"
import { mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { setupDeps, insertTeam, insertMember } from "../helpers"
import { executeTeamSpawn, spawnFailures } from "../../src/tools/team-spawn"
import { executeTeamTasksAdd } from "../../src/tools/team-tasks-add"
import type { ToolDeps } from "../../src/types"
import { createV2Client } from "../../src/v2-client"

async function git(cwd: string, args: string[]): Promise<string> {
  const proc = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" })
  const [stdout, stderr, exit] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  if (exit !== 0) throw new Error(stderr.trim() || `git ${args.join(" ")} exited with code ${exit}`)
  return stdout
}

describe("team_spawn", () => {
  let deps: ReturnType<typeof setupDeps>

  beforeEach(() => {
    deps = setupDeps()
    insertTeam(deps.db, "t1", "my-team", "lead-sess")
  })

  test("spawns a teammate and registers in DB + registry", async () => {
    const result = await executeTeamSpawn(deps, {
      name: "alice",
      agent: "build",
      prompt: "Fix the tests",
    }, "lead-sess")

    expect(result).toContain("alice")
    expect(result).toContain("spawned")

    // Check DB
    const row = deps.db.query("SELECT * FROM team_member WHERE name = ?").get("alice") as Record<string, unknown>
    expect(row).toBeTruthy()
    expect(row.agent).toBe("build")
    expect(row.status).toBe("busy")
    expect(row.execution_status).toBe("starting")

    // Check registry
    expect(deps.registry.isTeamSession(row.session_id as string)).toBe(true)

    // Check client calls: session.create + promptAsync
    const createCalls = deps.client.calls.filter(c => c.method === "session.create")
    expect(createCalls).toHaveLength(1)
    const promptCalls = deps.client.calls.filter(c => c.method === "session.promptAsync")
    expect(promptCalls).toHaveLength(1)
  })

  test("grants every teammate Code Mode access (execute allow) so read-only agents can reach team tools", async () => {
    await executeTeamSpawn(deps, {
      name: "scout",
      agent: "explore",
      prompt: "Map the codebase",
    }, "lead-sess")
    const createCalls = deps.client.calls.filter(c => c.method === "session.create")
    const permission = (createCalls[0]?.args[0] as { permission?: Array<{
      permission: string
      pattern: string
      action: string
    }> })?.permission
    expect(permission).toContainEqual({ permission: "execute", pattern: "*", action: "allow" })
    expect(permission).toContainEqual({ permission: "team_message", pattern: "*", action: "allow" })
  })

  test("agent: null defaults to 'build' instead of hitting the NOT NULL constraint (issue #28)", async () => {
    const result = await executeTeamSpawn(deps, {
      name: "alice",
      agent: null,
      prompt: "Fix the tests",
    }, "lead-sess")

    expect(result).toContain("alice")
    expect(result).toContain("spawned")

    const row = deps.db.query("SELECT agent FROM team_member WHERE name = ?").get("alice") as { agent: string }
    expect(row.agent).toBe("build")

    const promptCall = deps.client.calls.find(c => c.method === "session.promptAsync")
    const opts = promptCall!.args[0] as { agent?: string }
    expect(opts.agent).toBe("build")
  })

  test("agent: undefined defaults to 'build'", async () => {
    const result = await executeTeamSpawn(deps, {
      name: "alice",
      agent: undefined,
      prompt: "Fix the tests",
    }, "lead-sess")

    expect(result).toContain("alice")

    const row = deps.db.query("SELECT agent FROM team_member WHERE name = ?").get("alice") as { agent: string }
    expect(row.agent).toBe("build")
  })

  test("records a busy-start baseline on spawn (regression: fresh member inserted directly as busy, never fires a ready->busy transition event)", async () => {
    const result = await executeTeamSpawn(deps, {
      name: "alice",
      agent: "build",
      prompt: "Fix the tests",
    }, "lead-sess")
    expect(result).toContain("spawned")

    const row = deps.db.query("SELECT session_id FROM team_member WHERE name = ?").get("alice") as { session_id: string }
    // team-spawn.ts inserts the row with status='busy' directly -- there is no
    // status-event transition for the watchdog to hook. isTimeStalled must still
    // see a baseline from the moment of spawn, or a teammate stalled on its very
    // first action (the exact pattern this checklist item tests) is invisible.
    expect(deps.progressTracker.isTimeStalled(row.session_id, 0)).toBe(true)
  })

  test("rejects if caller is not the lead", async () => {
    insertMember(deps.db, "t1", "bob", "bob-sess")
    deps.registry.register("t1", "bob", "bob-sess")

    await expect(executeTeamSpawn(deps, {
      name: "alice",
      agent: "build",
      prompt: "Fix the tests",
    }, "bob-sess")).rejects.toThrow("Only the team lead")
  })

  test("rejects duplicate member name", async () => {
    await executeTeamSpawn(deps, { name: "alice", agent: "build", prompt: "task 1" }, "lead-sess")
    await expect(executeTeamSpawn(deps, { name: "alice", agent: "build", prompt: "task 2" }, "lead-sess"))
      .rejects.toThrow("already exists")
  })

  test("rejects if session is not in any team", async () => {
    await expect(executeTeamSpawn(deps, {
      name: "alice",
      agent: "build",
      prompt: "Fix the tests",
    }, "random-sess")).rejects.toThrow("not in a team")
  })

  test("rejects invalid member name", async () => {
    await expect(executeTeamSpawn(deps, {
      name: "lead",
      agent: "build",
      prompt: "Fix the tests",
    }, "lead-sess")).rejects.toThrow("reserved")
  })

  test("context message instructs teammate to mark tasks complete before messaging lead", async () => {
    await executeTeamSpawn(deps, {
      name: "alice",
      agent: "build",
      prompt: "Fix the tests",
    }, "lead-sess")

    const promptCall = deps.client.calls.find(c => c.method === "session.promptAsync")
    expect(promptCall).toBeTruthy()
    const text = (promptCall!.args[0] as { parts: Array<{ text: string }> }).parts[0]!.text

    // Should instruct to mark task complete
    expect(text).toContain("team_tasks_complete")
    // Should NOT have the old "STOP" as step 2 without mentioning task completion first
    expect(text).toMatch(/mark.*complete.*team_message/s)
  })

  describe("explicit assignment lifecycle", () => {
    async function add(content: string, depends_on: string[] = []) {
      const result = await executeTeamTasksAdd(deps, { tasks: [{ content, priority: "medium", depends_on }] }, "lead-sess")
      return result.match(/task_\S+/)![0]!
    }
    function state(id: string) {
      return deps.db.query("SELECT status, assignee FROM team_task WHERE id = ?").get(id)
    }
    for (const agent of ["build", "plan", "explore", "custom-reviewer"]) {
      test(`${agent} can own a task, complete it and unblock a dependent`, async () => {
        if (agent === "custom-reviewer") {
          Object.assign(deps.client, { agent: { readOnly: async () => true } })
        }
        const id = await add("Review")
        const next = await add("Integrate", [id])
        const result = await executeTeamSpawn(deps, {
          agent, name: "worker", prompt: "Review", claim_task: id, worktree: agent !== "build",
        }, "lead-sess")
        expect(state(next)).toEqual({ status: "blocked", assignee: null })
        expect(state(id)).toEqual({ status: "in_progress", assignee: "worker" })
        expect(result).toContain(`claimed task: ${id}`)
        const call = deps.client.calls.find(c => c.method === "session.promptAsync")!
        const input = call.args[0] as { sessionID: string; parts: Array<{ text: string }> }
        const text = input.parts[0]!.text
        expect(text).toContain(`assigned task ${id}`)
        expect(text).toContain("team_tasks_complete")
        if (agent !== "build") {
          const create = deps.client.calls.find(c => c.method === "session.create")!
          const { permission } = create.args[0] as { permission: unknown[] }
          for (const tool of ["edit", "bash"]) {
            expect(permission).toContainEqual({ permission: tool, pattern: "*", action: "deny" })
          }
          expect(deps.client.calls.some(c => c.method === "worktree.create")).toBe(false)
          expect(text).not.toContain("git commit")
        }
        await executeTeamTasksComplete(deps, { task_id: id }, input.sessionID)
        await executeTeamShutdown(deps, { member: "worker", force: true }, "lead-sess")
        expect(state(id)).toEqual({ status: "completed", assignee: "worker" })
        expect(state(next)).toEqual({ status: "pending", assignee: null })
      })
    }
    test("closing a read-only worker without completion releases its task only", async () => {
      const id = await add("Review")
      const next = await add("Integrate", [id])
      await executeTeamSpawn(deps, { agent: "plan", name: "worker", prompt: "Review", claim_task: id }, "lead-sess")
      expect(state(id)).toEqual({ status: "in_progress", assignee: "worker" })
      await executeTeamShutdown(deps, { member: "worker", force: true }, "lead-sess")
      expect(state(id)).toEqual({ status: "pending", assignee: null })
      expect(state(next)).toEqual({ status: "blocked", assignee: null })
    })
    test("a blocked read-only claim warns without injecting an assignment", async () => {
      const id = await add("Integrate", [await add("Review")])
      const result = await executeTeamSpawn(deps, { agent: "explore", name: "worker", prompt: "Review", claim_task: id }, "lead-sess")
      expect(result).toContain("could not claim task")
      expect(state(id)).toEqual({ status: "blocked", assignee: null })
      const call = deps.client.calls.find(c => c.method === "session.promptAsync")!
      expect(JSON.stringify(call.args)).not.toContain("You have been assigned task")
    })
  })

  test("claim_task atomically claims the task on the board and includes it in context", async () => {
    const addResult = await executeTeamTasksAdd(deps, { tasks: [
      { content: "Fix the login bug", priority: "high" },
    ] }, "lead-sess")
    const taskId = addResult.match(/task_\S+/)![0]!

    await executeTeamSpawn(deps, {
      name: "alice",
      agent: "build",
      prompt: "Fix the tests",
      claim_task: taskId,
    }, "lead-sess")

    // The task must be claimed (in_progress + assignee), not left pending.
    const task = deps.db.query("SELECT status, assignee FROM team_task WHERE id = ?").get(taskId) as Record<string, string>
    expect(task.status).toBe("in_progress")
    expect(task.assignee).toBe("alice")

    const promptCall = deps.client.calls.find(c => c.method === "session.promptAsync")
    const text = (promptCall!.args[0] as { parts: Array<{ text: string }> }).parts[0]!.text
    expect(text).toContain(taskId)
    expect(text).toContain("Mark it complete when done")
  })

  test("claim_task that cannot be claimed still spawns but does not inject assignment and warns", async () => {
    const result = await executeTeamSpawn(deps, {
      name: "alice",
      agent: "build",
      prompt: "Fix the tests",
      claim_task: "task-does-not-exist",
    }, "lead-sess")

    expect(result).toContain("alice")
    expect(result).toContain("spawned")
    expect(result).toContain("could not claim task")

    const promptCall = deps.client.calls.find(c => c.method === "session.promptAsync")
    const text = (promptCall!.args[0] as { parts: Array<{ text: string }> }).parts[0]!.text
    expect(text).not.toContain("You have been assigned task")
  })

  test("context message does NOT include assigned task line when claim_task is absent", async () => {
    await executeTeamSpawn(deps, {
      name: "alice",
      agent: "build",
      prompt: "Fix the tests",
    }, "lead-sess")

    const promptCall = deps.client.calls.find(c => c.method === "session.promptAsync")
    expect(promptCall).toBeTruthy()
    const text = (promptCall!.args[0] as { parts: Array<{ text: string }> }).parts[0]!.text

    expect(text).not.toContain("You have been assigned task")
  })

  test("claim_task actually claims the task in the DB for the spawned teammate", async () => {
    deps.db.run(
      "INSERT INTO team_task (id, team_id, content, status, priority, time_created, time_updated) VALUES ('task_real', 't1', 'Do work', 'pending', 'medium', ?, ?)",
      [Date.now(), Date.now()],
    )

    await executeTeamSpawn(deps, {
      name: "alice",
      agent: "build",
      prompt: "Fix the tests",
      claim_task: "task_real",
    }, "lead-sess")

    const row = deps.db.query("SELECT status, assignee FROM team_task WHERE id = ?").get("task_real") as { status: string; assignee: string | null }
    expect(row.status).toBe("in_progress")
    expect(row.assignee).toBe("alice")
  })

  test("claim_task on a nonexistent task does not fail the spawn", async () => {
    const result = await executeTeamSpawn(deps, {
      name: "alice",
      agent: "build",
      prompt: "Fix the tests",
      claim_task: "task-123",
    }, "lead-sess")

    expect(result).toContain("alice")
    expect(result).toContain("spawned")
  })

  test("claim_task on an already-claimed task does not steal it or fail the spawn", async () => {
    deps.db.run(
      "INSERT INTO team_task (id, team_id, content, status, priority, assignee, time_created, time_updated) VALUES ('task_taken', 't1', 'Do work', 'in_progress', 'medium', 'bob', ?, ?)",
      [Date.now(), Date.now()],
    )

    const result = await executeTeamSpawn(deps, {
      name: "alice",
      agent: "build",
      prompt: "Fix the tests",
      claim_task: "task_taken",
    }, "lead-sess")

    expect(result).toContain("spawned")
    const row = deps.db.query("SELECT status, assignee FROM team_task WHERE id = ?").get("task_taken") as { status: string; assignee: string | null }
    expect(row.assignee).toBe("bob")
  })

  test("releases the claimed task if the spawn rolls back on delivery failure", async () => {
    deps.db.run(
      "INSERT INTO team_task (id, team_id, content, status, priority, time_created, time_updated) VALUES ('task_real', 't1', 'Do work', 'pending', 'medium', ?, ?)",
      [Date.now(), Date.now()],
    )
    deps.client.session.promptAsync = async () => { throw new Error("delivery failed") }

    await executeTeamSpawn(deps, {
      name: "alice",
      agent: "build",
      prompt: "Fix the tests",
      claim_task: "task_real",
    }, "lead-sess")

    // Give the microtask queue time to process the async .catch() rollback
    await new Promise(resolve => setTimeout(resolve, 10))

    const row = deps.db.query("SELECT status, assignee FROM team_task WHERE id = ?").get("task_real") as { status: string; assignee: string | null }
    expect(row.status).toBe("pending")
    expect(row.assignee).toBeNull()
  })

  test("response includes task summary without LLM instructions", async () => {
    const result = await executeTeamSpawn(deps, {
      name: "alice",
      agent: "build",
      prompt: "Fix the tests",
    }, "lead-sess")

    expect(result).toContain("alice")
    expect(result).toContain("Fix the tests")
    expect(result).not.toContain("STOP")
    expect(result).not.toContain("Do NOT call")
    expect(result).not.toContain("woken automatically")
  })

  test("rolls back DB, registry, and aborts session if promptAsync fails asynchronously", async () => {
    // Make promptAsync throw after session.create succeeds
    deps.client.session.promptAsync = async () => { throw new Error("promptAsync failed") }

    // Spawn returns immediately — fire-and-forget
    const result = await executeTeamSpawn(deps, {
      name: "alice",
      agent: "build",
      prompt: "Fix the tests",
    }, "lead-sess")

    expect(result).toContain("alice")

    // Give the microtask queue time to process the async .catch() rollback
    await new Promise(resolve => setTimeout(resolve, 10))

    // DB should have no member
    const row = deps.db.query("SELECT * FROM team_member WHERE name = 'alice'").get()
    expect(row).toBeNull()

    // Registry should be clean
    const members = deps.registry.listByTeam("t1")
    expect(members).toHaveLength(0)

    // session.abort should have been called
    const abortCalls = deps.client.calls.filter(c => c.method === "session.abort")
    expect(abortCalls).toHaveLength(1)
  })

  test("response is clean without LLM instructions", async () => {
    const result = await executeTeamSpawn(deps, {
      name: "alice",
      agent: "build",
      prompt: "Fix the tests",
    }, "lead-sess")

    expect(result).toContain("alice")
    expect(result).not.toContain("Do NOT call any tools")
    expect(result).not.toContain("STOP")
  })

  test("rolls back cleanly even if session.abort fails during promptAsync rollback", async () => {
    deps.client.session.promptAsync = async () => { throw new Error("promptAsync failed") }
    deps.client.session.abort = async () => { throw new Error("abort also failed") }

    // Spawn returns immediately — does NOT throw (fire-and-forget)
    const result = await executeTeamSpawn(deps, {
      name: "alice",
      agent: "build",
      prompt: "Fix the tests",
    }, "lead-sess")

    expect(result).toContain("alice")

    // Give the microtask queue time to process the async .catch() rollback
    await new Promise(resolve => setTimeout(resolve, 10))

    // DB and registry should still be cleaned up
    const row = deps.db.query("SELECT * FROM team_member WHERE name = 'alice'").get()
    expect(row).toBeNull()
    expect(deps.registry.listByTeam("t1")).toHaveLength(0)
  })

  test("context message includes structured completion format", async () => {
    await executeTeamSpawn(deps, {
      name: "alice", agent: "build", prompt: "Fix tests",
    }, "lead-sess")
    const promptCall = deps.client.calls.find(c => c.method === "session.promptAsync")
    const text = (promptCall!.args[0] as { parts: Array<{ text: string }> }).parts[0]!.text
    expect(text).toContain("<task-result>")
    expect(text).toContain("<status>")
    expect(text).toContain("<summary>")
  })

  test("read-only agent gets shorter tool list without write tools", async () => {
    await executeTeamSpawn(deps, {
      name: "alice", agent: "explore", prompt: "Research",
    }, "lead-sess")
    const promptCall = deps.client.calls.find(c => c.method === "session.promptAsync")
    const text = (promptCall!.args[0] as { parts: Array<{ text: string }> }).parts[0]!.text
    expect(text).toContain("team_message")
    expect(text).not.toContain("team_tasks_add")
    expect(text).not.toContain("team_tasks_complete")
    expect(text).not.toContain("team_claim")
  })

  // --- Worktree tests ---

  test("skips worktree for read-only agents (explore) even without explicit worktree: false", async () => {
    const result = await executeTeamSpawn(deps, {
      name: "researcher",
      agent: "explore",
      prompt: "Search the codebase",
    }, "lead-sess")

    // No worktree.create call — read-only agents don't need file isolation
    const wtCalls = deps.client.calls.filter(c => c.method === "worktree.create")
    expect(wtCalls).toHaveLength(0)

    // DB should have null worktree columns
    const row = deps.db.query("SELECT worktree_dir, worktree_branch FROM team_member WHERE name = ?").get("researcher") as Record<string, string | null>
    expect(row.worktree_dir).toBeNull()
    expect(row.worktree_branch).toBeNull()

    expect(result).toContain("researcher")
    expect(result).toContain("spawned")
  })

  test("skips worktree for read-only agents (plan) even without explicit worktree: false", async () => {
    const result = await executeTeamSpawn(deps, {
      name: "planner",
      agent: "plan",
      prompt: "Plan the architecture",
    }, "lead-sess")

    const wtCalls = deps.client.calls.filter(c => c.method === "worktree.create")
    expect(wtCalls).toHaveLength(0)

    const row = deps.db.query("SELECT worktree_dir, worktree_branch FROM team_member WHERE name = ?").get("planner") as Record<string, string | null>
    expect(row.worktree_dir).toBeNull()
    expect(row.worktree_branch).toBeNull()

    expect(result).toContain("planner")
    expect(result).toContain("spawned")
  })

  test("skips worktree creation when already inside a worktree", async () => {
    deps.directory = "/home/user/.local/share/opencode/worktree/abc123/some-worktree"
    const result = await executeTeamSpawn(deps, {
      name: "alice", agent: "build", prompt: "Fix tests",
    }, "lead-sess")
    const wtCalls = deps.client.calls.filter(c => c.method === "worktree.create")
    expect(wtCalls).toHaveLength(0)
    expect(result).toContain("alice")
    expect(result).toContain("spawned")
  })

  test("creates a worktree by default and stores dir/branch in DB", async () => {
    const result = await executeTeamSpawn(deps, {
      name: "alice",
      agent: "build",
      prompt: "Fix the tests",
    }, "lead-sess")

    // Worktree.create should have been called
    const wtCalls = deps.client.calls.filter(c => c.method === "worktree.create")
    expect(wtCalls).toHaveLength(1)
    expect((wtCalls[0]!.args[0] as Record<string, unknown>).worktreeCreateInput).toEqual({ name: "ensemble-test-project-my-team#t1-alice" })

    // DB should have worktree columns populated
    const row = deps.db.query("SELECT worktree_dir, worktree_branch FROM team_member WHERE name = ?").get("alice") as Record<string, string | null>
    expect(row.worktree_dir).toBeTruthy()
    expect(row.worktree_branch).toBeTruthy()

    // Result should mention the branch
    expect(result).toContain("branch:")
  })

  test("uses team id for worktree names so same-name teams in different projects do not collide", async () => {
    deps.db.run(
      "INSERT OR IGNORE INTO project (id, name, path, status, time_created, time_updated) VALUES (?, ?, ?, 'active', ?, ?)",
      ["/tmp/other-project", "other-project", "/tmp/other-project", Date.now(), Date.now()]
    )
    deps.db.run(
      "INSERT INTO team (id, name, project_id, lead_session_id, status, delegate, time_created, time_updated) VALUES (?, ?, ?, ?, 'active', 0, ?, ?)",
      ["t2", "my-team", "/tmp/other-project", "other-lead", Date.now(), Date.now()]
    )

    await executeTeamSpawn(deps, { name: "alice", agent: "build", prompt: "Fix tests" }, "lead-sess")
    await executeTeamSpawn(deps, { name: "alice", agent: "build", prompt: "Fix tests" }, "other-lead")

    const names = deps.client.calls
      .filter(c => c.method === "worktree.create")
      .map(c => ((c.args[0] as { worktreeCreateInput: { name: string } }).worktreeCreateInput).name)
    expect(names).toEqual(["ensemble-test-project-my-team#t1-alice", "ensemble-other-project-my-team#t2-alice"])
  })

  test("skips worktree when worktree: false", async () => {
    const result = await executeTeamSpawn(deps, {
      name: "alice",
      agent: "explore",
      prompt: "Research the codebase",
      worktree: false,
    }, "lead-sess")

    // No worktree.create call
    const wtCalls = deps.client.calls.filter(c => c.method === "worktree.create")
    expect(wtCalls).toHaveLength(0)

    // DB should have null worktree columns
    const row = deps.db.query("SELECT worktree_dir, worktree_branch FROM team_member WHERE name = ?").get("alice") as Record<string, string | null>
    expect(row.worktree_dir).toBeNull()
    expect(row.worktree_branch).toBeNull()

    // Result should not mention branch
    expect(result).not.toContain("branch:")
  })

  test("falls back to shared directory if worktree creation fails", async () => {
    deps.client.worktree.create = async () => { throw new Error("worktree failed") }

    const result = await executeTeamSpawn(deps, {
      name: "alice",
      agent: "build",
      prompt: "Fix the tests",
    }, "lead-sess")

    // Should still succeed — just without worktree
    expect(result).toContain("alice")
    expect(result).toContain("spawned")

    // DB should have null worktree columns
    const row = deps.db.query("SELECT worktree_dir, worktree_branch FROM team_member WHERE name = ?").get("alice") as Record<string, string | null>
    expect(row.worktree_dir).toBeNull()
    expect(row.worktree_branch).toBeNull()

    // Toast warning should have been fired
    const toasts = deps.client.calls.filter(c => c.method === "tui.showToast")
    expect(toasts.length).toBeGreaterThan(0)
  })

  test("rolls back member asynchronously if promptAsync fails (fire-and-forget)", async () => {
    deps.client.session.promptAsync = async () => { throw new Error("promptAsync failed") }

    // Spawn returns immediately — does NOT throw
    const result = await executeTeamSpawn(deps, {
      name: "alice",
      agent: "build",
      prompt: "Fix the tests",
    }, "lead-sess")

    expect(result).toContain("alice")
    expect(result).toContain("spawned")

    // Give the microtask queue time to process the async .catch() rollback
    await new Promise(resolve => setTimeout(resolve, 10))

    // Member should be cleaned up from DB
    const row = deps.db.query("SELECT name FROM team_member WHERE name = ?").get("alice")
    expect(row).toBeNull()

    // Worktree should have been removed during rollback
    const removeCalls = deps.client.calls.filter(c => c.method === "worktree.remove")
    expect(removeCalls).toHaveLength(1)
  })

  test("context message mentions branch when worktree is active", async () => {
    await executeTeamSpawn(deps, {
      name: "alice",
      agent: "build",
      prompt: "Fix the tests",
    }, "lead-sess")

    const promptCall = deps.client.calls.find(c => c.method === "session.promptAsync")
    const text = (promptCall!.args[0] as { parts: Array<{ text: string }> }).parts[0]!.text

    expect(text).toContain("worktree")
    expect(text).toContain("branch")
  })

  test("context message does NOT include cd instruction when workspace binding succeeds", async () => {
    await executeTeamSpawn(deps, {
      name: "alice",
      agent: "build",
      prompt: "Fix the tests",
    }, "lead-sess")

    const promptCall = deps.client.calls.find(c => c.method === "session.promptAsync")
    const text = (promptCall!.args[0] as { parts: Array<{ text: string }> }).parts[0]!.text

    // Workspace binding succeeded — server handles CWD, no cd instruction needed
    expect(text).toContain("worktree")
    expect(text).toContain("branch")
    expect(text).not.toContain("cd to:")
  })

  test("context message includes cd instruction when workspace.create fails (fallback)", async () => {
    deps.client.workspace.create = async () => { throw new Error("workspace failed") }

    await executeTeamSpawn(deps, {
      name: "alice",
      agent: "build",
      prompt: "Fix the tests",
    }, "lead-sess")

    const promptCall = deps.client.calls.find(c => c.method === "session.promptAsync")
    const text = (promptCall!.args[0] as { parts: Array<{ text: string }> }).parts[0]!.text

    // Workspace binding failed — fallback to prompt-based CWD
    expect(text).toContain("/tmp/worktree-")
    expect(text).toContain("cd to:")
  })

  test("context message does not include worktree directory when worktree: false", async () => {
    await executeTeamSpawn(deps, {
      name: "alice",
      agent: "explore",
      prompt: "Research",
      worktree: false,
    }, "lead-sess")

    const promptCall = deps.client.calls.find(c => c.method === "session.promptAsync")
    const text = (promptCall!.args[0] as { parts: Array<{ text: string }> }).parts[0]!.text

    expect(text).not.toContain("/tmp/worktree-")
    expect(text).not.toContain("cd")
  })

  test("context message does not mention worktree when worktree: false", async () => {
    await executeTeamSpawn(deps, {
      name: "alice",
      agent: "explore",
      prompt: "Research",
      worktree: false,
    }, "lead-sess")

    const promptCall = deps.client.calls.find(c => c.method === "session.promptAsync")
    const text = (promptCall!.args[0] as { parts: Array<{ text: string }> }).parts[0]!.text

    expect(text).not.toContain("worktree")
  })

  // --- Workspace binding tests (P0-1) ---

  test("calls workspace.create after worktree.create and passes workspaceID to session.create", async () => {
    await executeTeamSpawn(deps, {
      name: "alice",
      agent: "build",
      prompt: "Fix the tests",
    }, "lead-sess")

    // workspace.create should have been called with the worktree branch
    const wsCalls = deps.client.calls.filter(c => c.method === "workspace.create")
    expect(wsCalls).toHaveLength(1)
    const wsArgs = wsCalls[0]!.args[0] as { branch?: string }
    expect(wsArgs.branch).toContain("ensemble-")

    // session.create should have workspaceID, NOT directory
    const createCall = deps.client.calls.find(c => c.method === "session.create")
    const createArgs = createCall!.args[0] as { workspaceID?: string; directory?: string }
    expect(createArgs.workspaceID).toBeTruthy()
    expect(createArgs.directory).toBeUndefined()
  })

  test("stores workspace_id in DB", async () => {
    await executeTeamSpawn(deps, {
      name: "alice",
      agent: "build",
      prompt: "Fix the tests",
    }, "lead-sess")

    const row = deps.db.query("SELECT workspace_id FROM team_member WHERE name = ?").get("alice") as { workspace_id: string | null }
    expect(row.workspace_id).toBeTruthy()
  })

  test("workspace.create failure is non-fatal — spawn still succeeds", async () => {
    deps.client.workspace.create = async () => { throw new Error("workspace failed") }

    const result = await executeTeamSpawn(deps, {
      name: "alice",
      agent: "build",
      prompt: "Fix the tests",
    }, "lead-sess")

    expect(result).toContain("alice")
    expect(result).toContain("spawned")

    // session.create should NOT have workspaceID (fallback)
    const createCall = deps.client.calls.find(c => c.method === "session.create")
    const createArgs = createCall!.args[0] as { workspaceID?: string }
    expect(createArgs.workspaceID).toBeUndefined()
  })

  test("skips workspace.create when worktree: false", async () => {
    await executeTeamSpawn(deps, {
      name: "alice",
      agent: "explore",
      prompt: "Research",
      worktree: false,
    }, "lead-sess")

    const wsCalls = deps.client.calls.filter(c => c.method === "workspace.create")
    expect(wsCalls).toHaveLength(0)
  })

  test("rolls back workspace when session.create fails", async () => {
    deps.client.session.create = async () => { throw new Error("session failed") }

    await expect(executeTeamSpawn(deps, {
      name: "alice",
      agent: "build",
      prompt: "Fix tests",
    }, "lead-sess")).rejects.toThrow("session failed")

    const wsRemoveCalls = deps.client.calls.filter(c => c.method === "workspace.remove")
    expect(wsRemoveCalls).toHaveLength(1)
  })

  test("rolls back workspace in promptAsync catch handler", async () => {
    deps.client.session.promptAsync = async () => { throw new Error("delivery failed") }

    await executeTeamSpawn(deps, {
      name: "alice",
      agent: "build",
      prompt: "Fix tests",
    }, "lead-sess")

    // Give microtask queue time to process .catch() rollback
    await new Promise(resolve => setTimeout(resolve, 10))

    const wsRemoveCalls = deps.client.calls.filter(c => c.method === "workspace.remove")
    expect(wsRemoveCalls).toHaveLength(1)
  })
})

describe("team_spawn — plan approval", () => {
  let deps: ReturnType<typeof setupDeps>

  beforeEach(() => {
    deps = setupDeps()
    insertTeam(deps.db, "t1", "my-team", "lead-sess")
  })

  test("sets plan_approval='pending' in DB when plan_approval: true", async () => {
    await executeTeamSpawn(deps, {
      name: "alice",
      agent: "build",
      prompt: "Refactor auth",
      plan_approval: true,
    }, "lead-sess")

    const row = deps.db.query("SELECT plan_approval FROM team_member WHERE name = ?").get("alice") as { plan_approval: string }
    expect(row.plan_approval).toBe("pending")
  })

  test("sets plan_approval='none' in DB when plan_approval is not set", async () => {
    await executeTeamSpawn(deps, {
      name: "alice",
      agent: "build",
      prompt: "Fix tests",
    }, "lead-sess")

    const row = deps.db.query("SELECT plan_approval FROM team_member WHERE name = ?").get("alice") as { plan_approval: string }
    expect(row.plan_approval).toBe("none")
  })

  test("context message includes PLAN MODE instructions when plan_approval: true", async () => {
    await executeTeamSpawn(deps, {
      name: "alice",
      agent: "build",
      prompt: "Refactor auth",
      plan_approval: true,
    }, "lead-sess")

    const promptCall = deps.client.calls.find(c => c.method === "session.promptAsync")
    const text = (promptCall!.args[0] as { parts: Array<{ text: string }> }).parts[0]!.text

    expect(text).toContain("PLAN MODE")
    expect(text).toContain("Do NOT write or modify any files")
    expect(text).toContain("approval")
  })

  test("context message does NOT include PLAN MODE when plan_approval is false/absent", async () => {
    await executeTeamSpawn(deps, {
      name: "alice",
      agent: "build",
      prompt: "Fix tests",
    }, "lead-sess")

    const promptCall = deps.client.calls.find(c => c.method === "session.promptAsync")
    const text = (promptCall!.args[0] as { parts: Array<{ text: string }> }).parts[0]!.text

    expect(text).not.toContain("PLAN MODE")
  })

  test("return message includes plan mode indicator when plan_approval: true", async () => {
    const result = await executeTeamSpawn(deps, {
      name: "alice",
      agent: "build",
      prompt: "Refactor auth",
      plan_approval: true,
    }, "lead-sess")

    expect(result).toContain("plan mode")
  })
})

describe("team_spawn — agent mode enforcement", () => {
  let deps: ReturnType<typeof setupDeps>

  beforeEach(() => {
    deps = setupDeps()
    insertTeam(deps.db, "t1", "my-team", "lead-sess")
  })

  const TEAM_TOOL_PERMISSIONS = [
    { permission: "team_message", pattern: "*", action: "allow" },
    { permission: "team_broadcast", pattern: "*", action: "allow" },
    { permission: "team_tasks_list", pattern: "*", action: "allow" },
    { permission: "team_tasks_add", pattern: "*", action: "allow" },
    { permission: "team_tasks_complete", pattern: "*", action: "allow" },
    { permission: "team_claim", pattern: "*", action: "allow" },
    { permission: "team_results", pattern: "*", action: "allow" },
    { permission: "team_status", pattern: "*", action: "allow" },
    { permission: "team_view", pattern: "*", action: "allow" },
    { permission: "execute", pattern: "*", action: "allow" },
  ]

  test("plan agent gets deny rules + team tool allow (no worktree) on session.create", async () => {
    await executeTeamSpawn(deps, { name: "planner", agent: "plan", prompt: "Plan it" }, "lead-sess")

    const createCall = deps.client.calls.find(c => c.method === "session.create")
    const opts = createCall!.args[0] as { permission?: Array<{ permission: string; pattern: string; action: string }> }
    expect(opts.permission).toEqual([
      { permission: "edit", pattern: "*", action: "deny" },
      { permission: "bash", pattern: "*", action: "deny" },
      ...TEAM_TOOL_PERMISSIONS,
    ])
  })

  test("explore agent gets deny rules + team tool allow (no worktree) on session.create", async () => {
    await executeTeamSpawn(deps, { name: "explorer", agent: "explore", prompt: "Explore it" }, "lead-sess")

    const createCall = deps.client.calls.find(c => c.method === "session.create")
    const opts = createCall!.args[0] as { permission?: Array<{ permission: string; pattern: string; action: string }> }
    expect(opts.permission).toEqual([
      { permission: "edit", pattern: "*", action: "deny" },
      { permission: "bash", pattern: "*", action: "deny" },
      ...TEAM_TOOL_PERMISSIONS,
    ])
  })

  test("build agent gets worktree allow + team tool allow rules (no deny)", async () => {
    await executeTeamSpawn(deps, { name: "builder", agent: "build", prompt: "Build it" }, "lead-sess")

    const createCall = deps.client.calls.find(c => c.method === "session.create")
    const opts = createCall!.args[0] as { permission?: Array<{ permission: string; pattern: string; action: string }> }
    expect(opts.permission).toEqual([
      { permission: "edit", pattern: "/tmp/worktree-ensemble-test-project-my-team#t1-builder/**", action: "allow" },
      { permission: "edit", pattern: "*", action: "allow" },
      { permission: "bash", pattern: "*", action: "allow" },
      ...TEAM_TOOL_PERMISSIONS,
    ])
  })

  test("an agent whose own rules deny edits is spawned read-only without a worktree", async () => {
    const client = deps.client as unknown as { agent?: { readOnly(agent: string): Promise<boolean | undefined> } }
    client.agent = { readOnly: async (agent) => agent === "code-reviewer" }
    try {
      await executeTeamSpawn(deps, { name: "reviewer", agent: "code-reviewer", prompt: "Review it" }, "lead-sess")
      expect(deps.client.calls.some(c => c.method === "worktree.create")).toBe(false)
      const createCall = deps.client.calls.find(c => c.method === "session.create")
      const opts = createCall!.args[0] as { permission?: Array<{ permission: string; pattern: string; action: string }> }
      expect(opts.permission).toEqual([
        { permission: "edit", pattern: "*", action: "deny" },
        { permission: "bash", pattern: "*", action: "deny" },
        ...TEAM_TOOL_PERMISSIONS,
      ])
    } finally {
      delete client.agent
    }
  })

  test("plan agent gets agent type on promptAsync without deprecated tools field", async () => {
    await executeTeamSpawn(deps, { name: "planner", agent: "plan", prompt: "Plan it" }, "lead-sess")

    const promptCall = deps.client.calls.find(c => c.method === "session.promptAsync")
    const opts = promptCall!.args[0] as { agent?: string; tools?: unknown }
    expect(opts.agent).toBe("plan")
    expect(opts.tools).toBeUndefined()
  })

  test("explore agent gets agent type on promptAsync without deprecated tools field", async () => {
    await executeTeamSpawn(deps, { name: "explorer", agent: "explore", prompt: "Explore it" }, "lead-sess")

    const promptCall = deps.client.calls.find(c => c.method === "session.promptAsync")
    const opts = promptCall!.args[0] as { agent?: string; tools?: unknown }
    expect(opts.agent).toBe("explore")
    expect(opts.tools).toBeUndefined()
  })

  test("build agent does NOT get tools restriction on promptAsync", async () => {
    await executeTeamSpawn(deps, { name: "builder", agent: "build", prompt: "Build it" }, "lead-sess")

    const promptCall = deps.client.calls.find(c => c.method === "session.promptAsync")
    const opts = promptCall!.args[0] as { agent?: string; tools?: unknown }
    expect(opts.agent).toBe("build")
    expect(opts.tools).toBeUndefined()
  })
})

describe("team_spawn — AGENTS.md NOT loaded into context", () => {
  let deps: ReturnType<typeof setupDeps>

  beforeEach(() => {
    deps = setupDeps()
    insertTeam(deps.db, "t1", "my-team", "lead-sess")
  })

  test("does not include AGENTS.md content in context message even when file exists", async () => {
    // Create a temporary AGENTS.md in the test directory
    const tmpDir = await import("node:fs/promises").then(fs => fs.mkdtemp("/tmp/ensemble-test-"))
    const agentsPath = `${tmpDir}/AGENTS.md`
    await Bun.write(agentsPath, "# Test Guidelines\nUse TypeScript strict mode.")
    deps.directory = tmpDir

    try {
      await executeTeamSpawn(deps, {
        name: "alice",
        agent: "build",
        prompt: "Fix tests",
      }, "lead-sess")

      const promptCall = deps.client.calls.find(c => c.method === "session.promptAsync")
      const text = (promptCall!.args[0] as { parts: Array<{ text: string }> }).parts[0]!.text

      expect(text).not.toContain("Project guidelines (from AGENTS.md)")
      expect(text).not.toContain("Use TypeScript strict mode")
    } finally {
      await import("node:fs/promises").then(fs => fs.rm(tmpDir, { recursive: true }))
    }
  })
})

describe("team_spawn — fire-and-forget promptAsync", () => {
  let deps: ReturnType<typeof setupDeps>

  beforeEach(() => {
    deps = setupDeps()
    insertTeam(deps.db, "t1", "my-team", "lead-sess")
  })

  test("returns immediately even if promptAsync never resolves", async () => {
    // Mock promptAsync to hang forever — simulates broken transport / slow proxy
    deps.client.session.promptAsync = () => new Promise(() => { /* never resolves */ })

    const result = await executeTeamSpawn(deps, {
      name: "alice",
      agent: "build",
      prompt: "Fix tests",
    }, "lead-sess")

    expect(result).toContain("alice")
    expect(result).toContain("spawned")

    // Member should be registered in DB
    const row = deps.db.query("SELECT status FROM team_member WHERE name = ?").get("alice") as { status: string }
    expect(row.status).toBe("busy")
  })

  test("cleans up member if promptAsync rejects asynchronously", async () => {
    let rejectFn: (err: Error) => void
    deps.client.session.promptAsync = () => new Promise((_resolve, reject) => {
      rejectFn = reject
    })

    const result = await executeTeamSpawn(deps, {
      name: "bob",
      agent: "build",
      prompt: "Fix tests",
    }, "lead-sess")

    expect(result).toContain("bob")

    // Member exists initially
    const before = deps.db.query("SELECT name FROM team_member WHERE name = ?").get("bob")
    expect(before).toBeTruthy()

    // Now reject the promise — async rollback should clean up
    rejectFn!(new Error("delivery failed"))
    // Give the microtask queue time to process the .catch()
    await new Promise(resolve => setTimeout(resolve, 10))

    const after = deps.db.query("SELECT name FROM team_member WHERE name = ?").get("bob")
    expect(after).toBeNull()
  })

  test("notifies lead via team_message when promptAsync fails", async () => {
    deps.client.session.promptAsync = async () => { throw new Error("delivery failed") }

    await executeTeamSpawn(deps, {
      name: "charlie",
      agent: "build",
      prompt: "Fix tests",
    }, "lead-sess")

    // Give the microtask queue time to process the .catch()
    await new Promise(resolve => setTimeout(resolve, 10))

    // A message to the lead should be in the DB
    const msg = deps.db.query(
      "SELECT * FROM team_message WHERE team_id = ? AND to_name = 'lead' AND from_name = 'system'"
    ).get("t1") as Record<string, unknown> | null
    expect(msg).toBeTruthy()
    expect(msg!.content).toContain("charlie")
    expect(msg!.content).toContain("failed")
  })

  test("preserves the worktree branch before aborting on promptAsync failure", async () => {
    const repo = await mkdtemp(path.join(tmpdir(), "ensemble-spawn-rollback-"))
    const originalDirectory = deps.directory
    try {
      await git(repo, ["init"])
      await git(repo, ["config", "user.email", "test@example.com"])
      await git(repo, ["config", "user.name", "Test User"])
      await git(repo, ["commit", "--allow-empty", "-m", "init"])
      deps.directory = repo

      let rejectFn: ((err: Error) => void) | undefined
      deps.client.session.promptAsync = () => new Promise((_resolve, reject) => { rejectFn = reject })

      await executeTeamSpawn(deps, { name: "alice", agent: "build", prompt: "Fix tests" }, "lead-sess")

      const worktreeCall = deps.client.calls.find(c => c.method === "worktree.create")
      const worktreeName = (worktreeCall!.args[0] as { worktreeCreateInput: { name: string } }).worktreeCreateInput.name
      await git(repo, ["branch", `ensemble-${worktreeName}`])

      rejectFn!(new Error("delivery failed"))
      await new Promise(resolve => setTimeout(resolve, 100))

      const branches = await git(repo, ["branch", "--list", "ensemble/preserved/*", "--format", "%(refname:short)"])
      expect(branches.trim()).toContain("alice")
    } finally {
      deps.directory = originalDirectory
      await rm(repo, { recursive: true, force: true })
    }
  })
})

describe("team_spawn — timeout on session.create / worktree.create", () => {
  let deps: ReturnType<typeof setupDeps>
  const originalTimeout = process.env.SPAWN_TIMEOUT_MS

  beforeEach(() => {
    process.env.SPAWN_TIMEOUT_MS = "500"
    deps = setupDeps()
    insertTeam(deps.db, "t1", "my-team", "lead-sess")
  })

  afterEach(() => {
    if (originalTimeout) { process.env.SPAWN_TIMEOUT_MS = originalTimeout }
    else { delete process.env.SPAWN_TIMEOUT_MS }
  })

  test("throws timeout error if session.create hangs beyond SPAWN_TIMEOUT_MS", async () => {
    // Mock session.create to never resolve (simulates git lock contention)
    deps.client.session.create = () => new Promise(() => { /* never resolves */ })

    await expect(executeTeamSpawn(deps, {
      name: "alice",
      agent: "build",
      prompt: "Fix tests",
    }, "lead-sess")).rejects.toThrow(/timed out/i)
  }, 10000)

  test("falls back to shared directory if worktree.create hangs beyond SPAWN_TIMEOUT_MS", async () => {
    // Mock worktree.create to never resolve
    deps.client.worktree.create = () => new Promise(() => { /* never resolves */ })

    const result = await executeTeamSpawn(deps, {
      name: "bob",
      agent: "build",
      prompt: "Fix tests",
      worktree: true,
    }, "lead-sess")

    // Should succeed with fallback — no worktree branch in output
    expect(result).toContain("bob")
    expect(result).toContain("spawned")
    expect(result).not.toContain("branch:")
  }, 10000)
})

describe("V2 isolated teammate spawn", () => {
  let root: string
  let leadDir: string
  let workerDir: string
  let base: string
  let leadHead: string

  beforeEach(async () => {
    spawnFailures.delete("t1")
    root = await realpath(await mkdtemp(path.join(tmpdir(), "ensemble-v2-spawn-")))
    await git(root, ["init", "-b", "main"])
    await git(root, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "default branch"])
    base = (await git(root, ["rev-parse", "HEAD"])).trim()
    leadDir = path.join(root, "opencode", "worktree", "lead")
    workerDir = path.join(root, "worker")
    await git(root, ["worktree", "add", "--detach", leadDir, base])
    await git(leadDir, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "lead change"])
    leadHead = (await git(leadDir, ["rev-parse", "HEAD"])).trim()
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  function setupV2(leadDirectory = leadDir) {
    const deps = setupDeps()
    insertTeam(deps.db, "t1", "my-team", "lead-sess")
    const calls: string[] = []
    const dispatched = Promise.withResolvers<void>()
    let childDir = leadDirectory
    let movedTo: string | undefined
    const ctx = {
      location: { directory: root, project: { id: "project" } },
      session: {
        create: async (input: Record<string, unknown>) => {
          calls.push("create")
          expect(input["parentID"]).toBe("lead-sess")
          return { id: "child-sess", location: { directory: childDir } }
        },
        get: async (input: Record<string, unknown>) => {
          if (input["sessionID"] === "lead-sess") return { location: { directory: leadDirectory } }
          calls.push("get child")
          return { location: { directory: childDir } }
        },
        move: async (input: Record<string, unknown>) => {
          calls.push("move")
          movedTo = input["directory"] as string
        },
        wait: async () => {
          calls.push("wait")
          if (movedTo) childDir = movedTo
        },
        prompt: async () => {
          calls.push(`prompt in ${childDir}`)
          dispatched.resolve()
        },
        remove: async () => { calls.push("remove session") },
        switchAgent: async () => undefined,
        switchModel: async () => undefined,
        interrupt: async () => undefined,
        active: async () => ({}),
        context: async () => [],
        synthetic: async () => undefined,
      },
      permission: {},
      worktree: {
        create: async (input: Record<string, unknown>) => {
          calls.push("worktree")
          // The lead checkout was added by Git, outside the host's inventory.
          if (input["from"] === leadDirectory) throw new Error("SourceDirectoryNotFoundError")
          await git(root, ["worktree", "add", "--detach", workerDir, String(input["branch"] ?? base)])
          return { directory: workerDir }
        },
        remove: async (input: Record<string, unknown>) => {
          calls.push("remove worktree")
          expect(input).toMatchObject({ directory: workerDir, force: false })
          await git(root, ["worktree", "remove", workerDir])
        },
        list: async () => [],
        refresh: async () => undefined,
      },
    }
    return { ctx, calls, dispatched: dispatched.promise, deps: { ...deps, directory: leadDirectory, client: createV2Client(ctx) } }
  }

  test.each(["non-Git directory", "repository with unborn HEAD"])("warns and spawns with ordinary permissions from a %s", async (mode) => {
    const directory = await realpath(await mkdtemp(path.join(tmpdir(), "ensemble-no-lead-commit-")))
    try {
      if (mode === "repository with unborn HEAD") await git(directory, ["init", "-b", "main"])
      const { ctx, calls, dispatched, deps } = setupV2(directory)
      const create = ctx.session.create
      ctx.session.create = async (input) => {
        expect(input).not.toHaveProperty("location")
        const rules = input["permissions"] as Array<{ action: string; resource: string; effect: string }>
        expect(rules).toContainEqual({ action: "execute", resource: "*", effect: "allow" })
        expect(rules).toContainEqual({ action: "team_message", resource: "*", effect: "allow" })
        expect(rules.map(rule => rule.action)).not.toContain("edit")
        expect(rules.map(rule => rule.action)).not.toContain("shell")
        return create(input)
      }

      const result = await executeTeamSpawn(deps, { name: "builder", prompt: "Implement change" }, "lead-sess")
      await dispatched

      expect(result).toMatch(/WARNING: .*share your working directory/)
      expect(calls).toEqual(["create", `prompt in ${directory}`])
      expect(deps.db.query("SELECT worktree_dir, worktree_branch, workspace_id FROM team_member WHERE name = ?").get("builder"))
        .toEqual({ worktree_dir: null, worktree_branch: null, workspace_id: null })
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  test("can retry the same worker name after session.create rejects", async () => {
    const { ctx, calls, dispatched, deps } = setupV2()
    const create = ctx.session.create
    ctx.session.create = async () => { throw new Error("Session creation rejected") }
    const args = { name: "builder", prompt: "Implement change" }

    await expect(executeTeamSpawn(deps, args, "lead-sess")).rejects.toThrow("Session creation rejected")
    ctx.session.create = create
    const result = await executeTeamSpawn(deps, args, "lead-sess")
    await dispatched

    expect(result).toContain("branch: ensemble-")
    expect(calls).toEqual(["worktree", "remove worktree", "worktree", "create", "move", "wait", "get child", `prompt in ${workerDir}`])
  })

  test("leaves a host-selected branch intact on rollback", async () => {
    const { ctx, calls, deps } = setupV2()
    const branch = "existing-worker-branch"
    await git(root, ["branch", branch, leadHead])
    ctx.worktree.create = async () => {
      await git(root, ["worktree", "add", workerDir, branch])
      return { directory: workerDir }
    }
    ctx.session.create = async () => { throw new Error("Session creation rejected") }

    await expect(executeTeamSpawn(deps, { name: "builder", prompt: "Implement change" }, "lead-sess"))
      .rejects.toThrow("Session creation rejected")
    expect(calls).toEqual(["remove worktree"])
    expect((await git(root, ["rev-parse", `refs/heads/${branch}`])).trim()).toBe(leadHead)
  })

  test("binds a linked child before dispatch and starts its branch at the detached lead's commit", async () => {
    const { calls, dispatched, deps } = setupV2()
    await executeTeamSpawn(deps, { name: "builder", prompt: "Implement change", model: "test/model" }, "lead-sess")
    await dispatched

    expect(calls).toEqual(["worktree", "create", "move", "wait", "get child", `prompt in ${workerDir}`])
    const row = deps.db.query("SELECT worktree_dir, worktree_branch FROM team_member WHERE name = ?").get("builder")
    const branch = (await git(workerDir, ["symbolic-ref", "--short", "HEAD"])).trim()
    expect(row).toEqual({ worktree_dir: workerDir, worktree_branch: branch })
    expect(branch).toMatch(/^ensemble-/)
    expect((await git(workerDir, ["rev-parse", "HEAD", `refs/heads/${branch}`])).trim().split("\n")).toEqual([leadHead, leadHead])
    expect((await git(root, ["rev-parse", "HEAD"])).trim()).toBe(base)
  })

  test("rolls back a child whose move leaves it in the lead checkout before claiming or prompting", async () => {
    const { ctx, calls, deps } = setupV2()
    ctx.session.wait = async () => { calls.push("wait") }
    await executeTeamTasksAdd(deps, { tasks: [{ content: "Implement change", priority: "medium" }] }, "lead-sess")
    const task = deps.db.query("SELECT id FROM team_task").get() as { id: string }

    await expect(executeTeamSpawn(deps, { name: "builder", prompt: "Implement change", claim_task: task.id }, "lead-sess")).rejects.toThrow(/location|directory/)
    expect(calls).toEqual(["worktree", "create", "move", "wait", "get child", "remove session", "remove worktree"])
    expect(deps.db.query("SELECT name FROM team_member WHERE name = ?").get("builder")).toBeNull()
    expect(deps.db.query("SELECT status, assignee FROM team_task WHERE id = ?").get(task.id)).toEqual({ status: "pending", assignee: null })
    expect(deps.registry.isTeamSession("child-sess")).toBe(false)
    expect(await git(root, ["branch", "--list", "ensemble-*"])).toBe("")
  })

  test("accepts a child created directly in its worktree without moving it", async () => {
    const { ctx, calls, deps } = setupV2()
    ctx.session.create = async (input) => {
      expect(input["location"]).toEqual({ directory: workerDir })
      return { id: "child-sess", location: { directory: workerDir, workspaceID: "ws_worker" } }
    }
    await executeTeamSpawn(deps, { name: "builder", prompt: "Implement change" }, "lead-sess")
    expect(calls).not.toContain("move")
    expect(deps.registry.isTeamSession("child-sess")).toBe(true)
  })

  test("leaves an existing worker branch untouched when git switch exits nonzero", async () => {
    const { ctx, calls, deps } = setupV2()
    const create = ctx.worktree.create
    let name = ""
    ctx.worktree.create = async (input) => {
      name = String(input["name"])
      await git(root, ["branch", name, base])
      return create(input)
    }
    await expect(executeTeamSpawn(deps, { name: "builder", prompt: "Implement change" }, "lead-sess")).rejects.toThrow(/already exists/)
    expect(calls).toEqual(["worktree", "remove worktree"])
    expect((await git(root, ["rev-parse", `refs/heads/${name}`])).trim()).toBe(base)
  })

  test("preserves a detached commit made by the host startup command", async () => {
    const { ctx, calls, deps } = setupV2()
    const create = ctx.worktree.create
    let actualHead = ""
    ctx.worktree.create = async (input) => {
      const result = await create(input)
      await git(workerDir, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "startup work"])
      actualHead = (await git(workerDir, ["rev-parse", "HEAD"])).trim()
      return result
    }

    const error = await executeTeamSpawn(deps, { name: "builder", prompt: "Implement change" }, "lead-sess").catch((err: Error) => err)
    expect(String(error)).toContain(leadHead)
    expect(String(error)).toContain(actualHead)
    expect(String(error)).toContain(workerDir)
    expect(calls).toEqual(["worktree"])
    expect((await git(workerDir, ["rev-parse", "HEAD"])).trim()).toBe(actualHead)
  })

  test.each(["missing", "failing"])("keeps a moved child's checkout when session.remove is %s", async (mode) => {
    const { ctx, calls, deps } = setupV2()
    const wait = ctx.session.wait
    ctx.session.wait = async () => {
      await wait()
      throw new Error("Move wait failed")
    }
    Object.assign(ctx.session, { remove: mode === "missing" ? undefined : async () => { throw new Error("Removal failed") } })

    const error = await executeTeamSpawn(deps, { name: "builder", prompt: "Implement change" }, "lead-sess").catch((err: Error) => err)
    expect(String(error)).toContain("child-sess")
    expect(String(error)).toContain(workerDir)
    expect(String(error)).toContain(mode === "missing" ? "session.remove is unavailable" : "Removal failed")
    expect(calls).toEqual(["worktree", "create", "move", "wait"])
    expect((await git(workerDir, ["rev-parse", "HEAD"])).trim()).toBe(leadHead)
    expect(await git(workerDir, ["symbolic-ref", "--short", "HEAD"])).toMatch(/^ensemble-/)
  })

  test("preserves a worker's detached commit if its first prompt rejects after execution", async () => {
    const { ctx, deps } = setupV2()
    ctx.session.prompt = async () => {
      await git(workerDir, ["switch", "--detach"])
      await git(workerDir, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "worker result"])
      throw new Error("Lost prompt response")
    }
    const notified = Promise.withResolvers<void>()
    deps.client.tui.showToast = async () => { notified.resolve() }
    await executeTeamSpawn(deps, { name: "builder", prompt: "Implement change", model: "test/model" }, "lead-sess")
    await notified.promise
    expect(await git(root, ["worktree", "list", "--porcelain"])).toContain(workerDir)
    expect((await git(workerDir, ["log", "-1", "--format=%s"])).trim()).toBe("worker result")
  })

  test.each([true, false])("releases a rejected first dispatch only if its child can be removed (%s)", async (canRemove) => {
    const { ctx, calls, deps } = setupV2()
    ctx.session.switchModel = async () => { throw new Error("Model selection rejected") }
    if (!canRemove) Object.assign(ctx.session, { remove: undefined })
    const notified = Promise.withResolvers<void>()
    deps.client.tui.showToast = async (options) => {
      if (options.variant === "error") notified.resolve()
    }
    await executeTeamSpawn(deps, { name: "builder", prompt: "Implement change", model: "test/model" }, "lead-sess")
    await notified.promise
    const msg = deps.db.query("SELECT content FROM team_message WHERE from_name = 'system' AND to_name = 'lead'").get() as { content: string }
    expect(msg.content).toContain("Model selection rejected")
    expect(calls).not.toContain(`prompt in ${workerDir}`)
    if (canRemove) {
      expect(calls.slice(-2)).toEqual(["remove session", "remove worktree"])
      expect(await git(root, ["worktree", "list", "--porcelain"])).not.toContain(workerDir)
    } else {
      expect(msg.content).toContain("child-sess")
      expect(msg.content).toContain(workerDir)
      expect((await git(workerDir, ["rev-parse", "HEAD"])).trim()).toBe(leadHead)
      expect(calls).not.toContain("remove worktree")
    }
  })

  test("refuses to use or remove a checkout that existed before worktree creation", async () => {
    const { ctx, calls, deps } = setupV2()
    await git(root, ["worktree", "add", "--detach", workerDir, leadHead])
    ctx.worktree.create = async () => ({ directory: workerDir })
    await expect(executeTeamSpawn(deps, { name: "builder", prompt: "Implement change" }, "lead-sess")).rejects.toThrow(/not a new worktree/)
    expect(calls).toEqual([])
    expect((await git(workerDir, ["rev-parse", "HEAD"])).trim()).toBe(leadHead)
  })

  test("removes a child returned after the spawn times out without moving or prompting it", async () => {
    const { ctx, calls, deps } = setupV2()
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const completed = Promise.withResolvers<void>()
    const create = ctx.session.create
    const provision = deps.client.createIsolatedSession!
    ctx.session.create = async (input) => {
      started.resolve()
      await release.promise
      return create(input)
    }
    deps.client.createIsolatedSession = (input) => provision(input).finally(() => completed.resolve())
    const oldTimeout = process.env.SPAWN_TIMEOUT_MS
    process.env.SPAWN_TIMEOUT_MS = "250"
    try {
      const spawn = executeTeamSpawn(deps, { name: "builder", prompt: "Implement change" }, "lead-sess")
      const rejected = expect(spawn).rejects.toThrow(/timed out/)
      await Promise.race([started.promise, rejected])
      await rejected
      expect(calls).toEqual(["worktree"])
      release.resolve()
      await completed.promise
      expect(calls).toEqual(["worktree", "create", "remove session", "remove worktree"])
      expect(deps.registry.isTeamSession("child-sess")).toBe(false)
      expect(deps.db.query("SELECT name FROM team_member WHERE name = ?").get("builder")).toBeNull()
      expect(await git(root, ["branch", "--list", "ensemble-*"])).toBe("")
    } finally {
      release.resolve()
      if (oldTimeout === undefined) delete process.env.SPAWN_TIMEOUT_MS
      else process.env.SPAWN_TIMEOUT_MS = oldTimeout
    }
  })

  test("rolls back a moved child whose session.wait never settles once the spawn times out", async () => {
    const { ctx, calls, deps } = setupV2()
    const completed = Promise.withResolvers<void>()
    const provision = deps.client.createIsolatedSession!
    ctx.session.wait = async () => {
      calls.push("wait")
      await new Promise<never>(() => {})
    }
    deps.client.createIsolatedSession = (input) => provision(input).finally(() => completed.resolve())
    const oldTimeout = process.env.SPAWN_TIMEOUT_MS
    process.env.SPAWN_TIMEOUT_MS = "250"
    try {
      await expect(executeTeamSpawn(deps, { name: "builder", prompt: "Implement change" }, "lead-sess")).rejects.toThrow(/timed out/)
      await completed.promise
      expect(calls).toEqual(["worktree", "create", "move", "wait", "remove session", "remove worktree"])
      expect(deps.registry.isTeamSession("child-sess")).toBe(false)
      expect(await git(root, ["branch", "--list", "ensemble-*"])).toBe("")
    } finally {
      if (oldTimeout === undefined) delete process.env.SPAWN_TIMEOUT_MS
      else process.env.SPAWN_TIMEOUT_MS = oldTimeout
    }
  }, 5000)
})
