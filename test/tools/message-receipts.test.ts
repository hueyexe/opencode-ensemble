import { countStalePeerMessages, sendMessage } from "../../src/messaging"
import { expect, test } from "bun:test"
import { flushWakes, insertMember, insertTeam, setupDeps } from "../helpers"
import { executeTeamMessage } from "../../src/tools/team-message"
import { executeTeamResults } from "../../src/tools/team-results"
import { recoverUndeliveredMessages } from "../../src/recovery"

function team() {
  const deps = setupDeps()
  insertTeam(deps.db, "t", "team", "lead-session")
  for (const name of ["alice", "bob"]) {
    insertMember(deps.db, "t", name, name)
    deps.registry.register("t", name, name)
  }
  const key = { to: "bob", request_id: "review-7" }
  const send = (text?: string) => executeTeamMessage(deps, { ...key, text }, "lead-session")
  return { deps, key, send }
}

for (const failure of ["throw", "reject", "sdk-error", "nested-error", "unsuccessful"]) {
  test(`a ${failure} leaves one readable message and a failed prompt receipt`, async () => {
    const { deps, send } = team()
    let calls = 0
    deps.client.session.promptAsync = () => {
      calls++
      if (failure === "throw") throw new Error("unavailable")
      if (failure === "reject") return Promise.reject(new Error("unavailable"))
      if (failure === "nested-error") return Promise.resolve({ data: { error: "offline" } })
      if (failure === "unsuccessful") return Promise.resolve({ success: false })
      return Promise.resolve({ error: "unavailable" })
    }
    const [first, retry] = await Promise.all([send("check patch"), send("check patch")])
    expect(first).toContain("queued")
    expect(retry).toContain("No new dispatch")
    await flushWakes()
    expect(await send()).toContain("prompt failed")
    expect((await recoverUndeliveredMessages(deps.db, deps.client, deps.registry)).scheduled).toBe(0)
    expect(calls).toBe(1)
    expect(await executeTeamResults(deps, {}, "bob")).toContain("check patch")
    expect(await executeTeamResults(deps, {}, "bob")).toBe("No unread messages.")
    expect(await send()).toContain("read via team_results")
  })
}

test("a hanging transport stays pending across recovery and never blocks the sender", async () => {
  const { deps, send } = team()
  deps.client.session.promptAsync = () => new Promise(() => {})
  expect(await send("check patch")).toContain("queued")
  expect(await send()).toContain("unconfirmed")
  expect((await recoverUndeliveredMessages(deps.db, deps.client, deps.registry)).scheduled).toBe(0)
})

test("a client acceptance is distinct from a recipient reading its inbox", async () => {
  const { send } = team()
  await send("check patch")
  await flushWakes()
  expect(await send()).toContain("accepted for delivery")
  await expect(send("another patch")).rejects.toThrow("different text")
})

test("receipts are scoped to sender, team and recipient", async () => {
  const { deps, key, send } = team()
  await send("check patch")
  await expect(executeTeamMessage(deps, key, "alice")).rejects.toThrow("No matching")
  await expect(executeTeamMessage(deps, { ...key, to: "alice" }, "lead-session")).rejects.toThrow("No matching")
  insertTeam(deps.db, "t2", "other", "other-lead")
  await expect(executeTeamMessage(deps, key, "other-lead")).rejects.toThrow("No matching")
})

test("a key cannot replay side effects", async () => {
  const { deps, key } = team()
  for (const flag of [{ force: true }, { model: "vendor/other" }, { approve: true }, { reject: "no" }]) {
    await expect(executeTeamMessage(deps, { ...key, ...flag, text: "x" }, "lead-session")).rejects.toThrow("plain messages")
  }
  expect(deps.db.query("SELECT id FROM team_message").all()).toHaveLength(0)
})

test("an unkeyed send reports queueing and preserves legacy recovery", async () => {
  const { deps } = team()
  deps.client.session.promptAsync = async () => { throw new Error("offline") }
  const result = await executeTeamMessage(deps, { to: "bob", text: "x" }, "alice")
  expect(result).toContain("queued")
  await flushWakes()
  expect((await recoverUndeliveredMessages(deps.db, deps.client, deps.registry)).scheduled).toBe(1)
  await flushWakes()
})

test("an uncertain keyed prompt never triggers a V1 idle wake, but stale ordinary mail still does", async () => {
  const { deps, send } = team()
  deps.client.session.promptAsync = () => new Promise(() => {})
  await send("check patch")
  const { db } = deps
  const count = () => countStalePeerMessages(db, "t", "bob", Date.now() - 5000)
  db.run("UPDATE team_message SET time_created = 1")
  expect(count()).toBe(0)
  sendMessage(db, { teamId: "t", from: "alice", to: "bob", content: "ordinary" })
  expect(count()).toBe(0)
  db.run("UPDATE team_message SET time_created = 1")
  expect(count()).toBe(1)
  expect(countStalePeerMessages(db, "t", "alice", Date.now())).toBe(0)
  await executeTeamResults(deps, {}, "bob")
  expect(count()).toBe(0)
})
