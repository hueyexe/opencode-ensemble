/**
 * PREFIX260: minimal opt-in stable prefix (ordering only).
 *
 * Contract:
 *  - default/false output is byte-identical to the original
 *  - stable=true only MOVES the static guidance before the original dynamic
 *    block; every non-empty original line is retained, and delivery
 *    (delivered/read side effects) is identical
 *  - the teammate prompt is unchanged (the option is lead-only ordering)
 *  - project/team isolation is preserved
 *  - the prefix is measured in UTF-8 bytes, with no token-savings claim
 */
import { describe, expect, test } from "bun:test"
import { setupDb, insertTeam, insertMember } from "./helpers"
import { buildLeadSystemPrompt, buildTeammateSystemPrompt } from "../src/system-prompt"
import { DEFAULT_CONFIG } from "../src/config"
import type { Database } from "../src/db"
import type { EnsembleConfig } from "../src/config"

const cfg = (over: Partial<EnsembleConfig> = {}) => ({ ...DEFAULT_CONFIG, ...over })
const STABLE = cfg({ systemPromptStablePrefix: true })
const enc = new TextEncoder()
const bytes = (s: string) => enc.encode(s).length

function commonPrefix(a: string, b: string): number {
  const A = enc.encode(a)
  const B = enc.encode(b)
  const n = Math.min(A.length, B.length)
  let i = 0
  while (i < n && A[i] === B[i]) i++
  return i
}

function insertTask(db: Database, teamId: string, id: string, status: string, assignee: string | null = null, updated = 1) {
  db.run(
    "INSERT INTO team_task (id, team_id, content, status, priority, assignee, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    [id, teamId, `Task ${id}`, status, "medium", assignee, updated, updated],
  )
}

function insertMessage(
  db: Database, teamId: string, id: string, from: string, to: string, content: string,
  opts: { delivered?: number; read?: number; suppressed?: number; time?: number } = {},
) {
  db.run(
    "INSERT INTO team_message (id, team_id, from_name, to_name, content, delivered, read, wake_suppressed, time_created) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    [id, teamId, from, to, content, opts.delivered ?? 0, opts.read ?? 0, opts.suppressed ?? 0, opts.time ?? Date.now()],
  )
}

function richTeam(memberCount = 3): Database {
  const db = setupDb()
  insertTeam(db, "t1", "alpha", "lead-sess")
  for (let i = 0; i < memberCount; i++) {
    insertMember(db, "t1", `m${i}`, `sess-${i}`, i === 0 ? "busy" : i === 1 ? "ready" : "error")
  }
  insertTask(db, "t1", "task-1", "in_progress", "m0", 10)
  insertTask(db, "t1", "task-2", "completed", "m1", 20)
  insertTask(db, "t1", "task-3", "pending", null, 30)
  insertMessage(db, "t1", "n1", "m0", "lead", "normal peer", { time: 100 })
  insertMessage(db, "t1", "s1", "m1", "lead", "suppressed follow-up", { suppressed: 1, time: 200 })
  insertMessage(db, "t1", "y1", "system", "lead", "system notice", { time: 300 })
  insertMessage(db, "t1", "x1", "m2", "lead", "already read", { read: 1, time: 400 })
  return db
}

function flags(db: Database) {
  return db.query("SELECT id, delivered, read FROM team_message WHERE team_id = 't1' ORDER BY id").all()
}

describe("stable prefix ordering (lead)", () => {
  test("opt-out is byte-identical to the original across modes and team sizes", () => {
    for (const mode of ["full", "state-only", "off"] as const) {
      for (const n of [0, 1, 4, 16]) {
        const a = richTeam(n)
        const b = richTeam(n)
        expect(buildLeadSystemPrompt(a, "t1", cfg({ systemPromptTeamState: mode, systemPromptStablePrefix: false })))
          .toBe(buildLeadSystemPrompt(b, "t1", cfg({ systemPromptTeamState: mode })))
      }
    }
  })

  test("stable keeps every non-empty original line (semantic parity)", () => {
    for (const mode of ["full", "state-only", "off"] as const) {
      const control = buildLeadSystemPrompt(richTeam(3), "t1", cfg({ systemPromptTeamState: mode }))
      const stable = buildLeadSystemPrompt(richTeam(3), "t1",
        cfg({ systemPromptStablePrefix: true, systemPromptTeamState: mode }))
      const norm = (s: string) => s.split("\n").filter((l) => l.length > 0).sort()
      expect(norm(stable)).toEqual(norm(control))
      // and the only structural difference is one blank separator line
      expect(stable.split("\n").length).toBe(control.split("\n").length + 1)
    }
  })

  test("stable keeps delivery side effects identical to the control", () => {
    const a = richTeam(3)
    const b = richTeam(3)
    buildLeadSystemPrompt(a, "t1", cfg())
    buildLeadSystemPrompt(b, "t1", STABLE)
    expect(flags(b)).toEqual(flags(a))
    // every pending row (peer, suppressed, system) was marked delivered;
    // read=1 row untouched; read stays 0 for delivered rows
    expect(flags(b)).toEqual([
      { id: "n1", delivered: 1, read: 0 },
      { id: "s1", delivered: 1, read: 0 },
      { id: "x1", delivered: 0, read: 1 },
      { id: "y1", delivered: 1, read: 0 },
    ])
  })

  test("guidance is before all dynamic content in stable mode", () => {
    const p = buildLeadSystemPrompt(richTeam(3), "t1", STABLE)
    const at = (needle: string) => p.indexOf(needle)
    expect(at("Spawn teammates ONE AT A TIME")).toBeGreaterThanOrEqual(0)
    for (const dynamic of ['You are leading team "alpha" with 3 active teammates.', "Teammates: ", "Tasks: ", "Active tasks:", "--- Team Messages ---"]) {
      expect(at(dynamic)).toBeGreaterThan(at("Spawn teammates ONE AT A TIME"))
    }
  })

  test("every inbox indication is retained in stable mode", () => {
    const p = buildLeadSystemPrompt(richTeam(3), "t1", STABLE)
    for (const content of ["normal peer", "suppressed follow-up", "system notice"]) {
      expect(p).toContain(content)
    }
    expect(p).not.toContain("already read")
  })

  test("stable prefix length over board changes is the guidance block, control is the count digit", () => {
    const db = setupDb()
    insertTeam(db, "t1", "alpha", "lead-sess")
    const zero = buildLeadSystemPrompt(db, "t1", STABLE)
    insertMember(db, "t1", "m0", "s0", "ready")
    insertTask(db, "t1", "task-1", "in_progress")
    const grown = buildLeadSystemPrompt(db, "t1", STABLE)
    const stablePrefix = commonPrefix(zero, grown)

    const cdb = setupDb()
    insertTeam(cdb, "t1", "alpha", "lead-sess")
    const controlZero = buildLeadSystemPrompt(cdb, "t1", cfg())
    insertMember(cdb, "t1", "m0", "s0", "ready")
    insertTask(cdb, "t1", "task-1", "in_progress")
    const controlGrown = buildLeadSystemPrompt(cdb, "t1", cfg())
    const controlPrefix = commonPrefix(controlZero, controlGrown)

    // stable prefix runs to the member-count digit inside the appended block
    const dynamicHead = 'You are leading team "alpha" with '
    expect(stablePrefix).toBe(bytes(zero.slice(0, zero.indexOf(dynamicHead) + dynamicHead.length)))
    expect(stablePrefix).toBeGreaterThan(1500)
    // control diverges at the same digit but has no guidance before it
    expect(controlPrefix).toBe(bytes(dynamicHead))
    expect(stablePrefix).toBeGreaterThan(controlPrefix * 20)
  })

  test("role change still cannot reuse a prefix (lead vs member)", () => {
    const db = richTeam(2)
    const lead = buildLeadSystemPrompt(db, "t1", STABLE)
    const mate = buildTeammateSystemPrompt(db, "t1", "m0", STABLE)
    expect(commonPrefix(lead, mate)).toBe(0)
  })
})

describe("stable prefix ordering (teammate unchanged)", () => {
  test("option has no effect on the teammate prompt", () => {
    const a = richTeam(2)
    const b = richTeam(2)
    expect(buildTeammateSystemPrompt(b, "t1", "m0", STABLE))
      .toBe(buildTeammateSystemPrompt(a, "t1", "m0", cfg()))
  })

  test("pre-spawn mail is still surfaced when the teammate prompt is built", () => {
    const db = setupDb()
    insertTeam(db, "t1", "alpha", "lead-sess")
    insertMessage(db, "t1", "p1", "lead", "bob", "BEFORE_JOIN", { time: 1 })
    insertMember(db, "t1", "bob", "bob-session")
    const p = buildTeammateSystemPrompt(db, "t1", "bob", STABLE)
    expect(p).toContain("BEFORE_JOIN")
    const row = db.query("SELECT delivered, read FROM team_message WHERE id = 'p1'").get() as { delivered: number; read: number }
    expect(row).toEqual({ delivered: 1, read: 0 })
  })
})

describe("project/team isolation", () => {
  test("building one team's prompt never shows or delivers another team's mail", () => {
    const db = setupDb()
    insertTeam(db, "tA", "team-a", "lead-a")
    insertTeam(db, "tB", "team-b", "lead-b")
    insertMessage(db, "tA", "a1", "m", "lead", "A-only")
    insertMessage(db, "tB", "b1", "m", "lead", "B-only")
    const a = buildLeadSystemPrompt(db, "tA", STABLE)
    expect(a).toContain("A-only")
    expect(a).not.toContain("B-only")
    const rows = db.query("SELECT id, delivered FROM team_message ORDER BY id").all()
    expect(rows).toEqual([{ id: "a1", delivered: 1 }, { id: "b1", delivered: 0 }])
    const b = buildLeadSystemPrompt(db, "tB", STABLE)
    expect(b).toContain("B-only")
    expect(b).not.toContain("A-only")
  })
})
