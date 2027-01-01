import test from "node:test"
import assert from "node:assert/strict"
import { testables } from "../index.mjs"

const { interpretCheckin, interpretCredits, cookieOf, apiKeyOf, errorText, errorType } = testables

test("checkin: 200 with credits -> claimed", () => {
  const r = interpretCheckin({ status: 200, ok: true, data: { credits: 20, streak: 3 } })
  assert.equal(r.outcome, "claimed")
  assert.equal(r.credit, 20)
  assert.equal(r.streak, 3)
  assert.match(r.message, /20/)
})

test("checkin: 200 with credits_awarded -> claimed", () => {
  const r = interpretCheckin({ status: 200, ok: true, data: { data: { credits_awarded: 20, streak_days: 5 } } })
  assert.equal(r.outcome, "claimed")
  assert.equal(r.credit, 20)
  assert.equal(r.streak, 5)
})

test("checkin: 200 without numbers -> claimed with generic message", () => {
  const r = interpretCheckin({ status: 200, ok: true, data: {} })
  assert.equal(r.outcome, "claimed")
  assert.equal(r.credit, undefined)
  assert.equal(r.message, "签到成功")
})

test("checkin: 409 -> done (already checked in today)", () => {
  const r = interpretCheckin({ status: 409, ok: false, data: null })
  assert.equal(r.outcome, "done")
})

test("checkin: 401 -> failed + signIn expired", () => {
  const r = interpretCheckin({ status: 401, ok: false, data: { error: { message: "unauthorized" } } })
  assert.equal(r.outcome, "failed")
  assert.equal(r.signIn, "expired")
  assert.match(r.message, /过期/)
})

test("checkin: 403 account_too_new -> ineligible", () => {
  const r = interpretCheckin({ status: 403, ok: false, data: { error: { type: "account_too_new", message: "x" } } })
  assert.equal(r.outcome, "ineligible")
})

test("checkin: 403 account_inactive -> ineligible", () => {
  const r = interpretCheckin({ status: 403, ok: false, data: { error: { type: "account_inactive" } } })
  assert.equal(r.outcome, "ineligible")
})

test("checkin: 403 需要网页登录 -> failed with server message", () => {
  const r = interpretCheckin({ status: 403, ok: false, data: { error: { type: "permission_error", message: "需要网页登录" } } })
  assert.equal(r.outcome, "failed")
  assert.equal(r.message, "需要网页登录")
  assert.equal(r.signIn, undefined)
})

test("checkin: 429 -> failed", () => {
  assert.equal(interpretCheckin({ status: 429, ok: false, data: null }).outcome, "failed")
})

test("checkin: network error -> failed with message", () => {
  const r = interpretCheckin({ status: 0, ok: false, error: "ECONNRESET" })
  assert.equal(r.outcome, "failed")
  assert.match(r.message, /ECONNRESET/)
})

test("credits: balance and held", () => {
  const info = interpretCredits({ status: 200, ok: true, data: { balance: 42, held: 0 } })
  assert.equal(info.balance, 42)
  assert.equal(info.held, 0)
})

test("credits: missing balance is an error, not zero", () => {
  const info = interpretCredits({ status: 200, ok: true, data: {} })
  assert.ok(info.error)
})

test("credits: 401 marks expired", () => {
  const info = interpretCredits({ status: 401, ok: false, data: null })
  assert.equal(info.expired, true)
})

test("auth accessors pick cookie vs api key", () => {
  assert.equal(cookieOf({ type: "oauth", access: "a=1; b=2" }), "a=1; b=2")
  assert.equal(cookieOf({ type: "api", key: "k" }), "")
  assert.equal(apiKeyOf({ type: "api", key: "k" }), "k")
  assert.equal(apiKeyOf({ type: "oauth", key: "k" }), "")
})

test("error text prefers nested error.message", () => {
  assert.equal(errorText({ error: { type: "x", message: "具体原因" } }), "具体原因")
  assert.equal(errorType({ error: { type: "account_too_new" } }), "account_too_new")
})
