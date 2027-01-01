// 集成测试：起一个本地假站点，把插件的 checkin / usage 钩子整条链路走一遍。
// 覆盖：Cookie 鉴权、API Key 鉴权、请求头形状、结果映射。
import test from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const seen = []
let server
let base

function startServer() {
  return new Promise((resolve) => {
    server = http.createServer((req, res) => {
      const chunks = []
      req.on("data", (c) => chunks.push(c))
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8")
        seen.push({ method: req.method, url: req.url, headers: req.headers, body })
        const cookie = req.headers.cookie || ""
        const bearer = req.headers.authorization || ""
        const json = (status, data) => {
          res.writeHead(status, { "content-type": "application/json" })
          res.end(JSON.stringify(data))
        }
        if (req.url === "/api/auth/me") {
          if (cookie.includes("vf_session=good")) return json(200, { user_id: "u_test", display_name: "Tester" })
          return json(401, { error: { message: "未登录" } })
        }
        if (req.url === "/api/checkin" && req.method === "POST") {
          if (cookie.includes("vf_session=good")) {
            if (req.headers["x-test-already"] === "1") return json(409, {})
            return json(200, { credits_awarded: 20, streak_days: 3 })
          }
          if (cookie.includes("vf_session=stale")) return json(401, { error: { message: "登录过期" } })
          return json(403, { error: { type: "permission_error", message: "需要网页登录" } })
        }
        if (req.url === "/v1/account/credits") {
          if (bearer === "Bearer good-key" || cookie.includes("vf_session=good")) return json(200, { balance: 42, held: 2 })
          return json(401, { error: { message: "无效凭据" } })
        }
        json(404, { detail: "Not Found" })
      })
    })
    server.listen(0, "127.0.0.1", () => {
      base = `http://127.0.0.1:${server.address().port}`
      resolve()
    })
  })
}

test.before(async () => {
  await startServer()
  process.env.MAGPIE_CREATIVE_BASE = base
  const mod = await import(`../index.mjs?base=${encodeURIComponent(base)}`)
  globalThis.__cfPlugin = mod.default
})

test.after(() => {
  server?.close()
})

async function plugin() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cf-test-"))
  return globalThis.__cfPlugin({ directory: dir })
}

const getCookie = async () => ({ type: "oauth", access: "vf_session=good", accountId: "creative-u_test", username: "Tester" })
const getStale = async () => ({ type: "oauth", access: "vf_session=stale" })
const getKey = async () => ({ type: "api", key: "good-key" })
const getBadKey = async () => ({ type: "api", key: "bad-key" })

test("checkin with web cookie: POST /api/checkin with cookie, claimed +20", async () => {
  seen.length = 0
  const p = await plugin()
  const r = await p.auth.checkin(getCookie)
  assert.equal(r.outcome, "claimed")
  assert.equal(r.credit, 20)
  assert.equal(r.streak, 3)
  const req = seen.find((x) => x.url === "/api/checkin")
  assert.ok(req, "should call /api/checkin")
  assert.equal(req.method, "POST")
  assert.match(req.headers.cookie, /vf_session=good/)
  assert.equal(req.headers.origin, base)
})

test("checkin with api key: action_required (web login needed), no request sent", async () => {
  seen.length = 0
  const p = await plugin()
  const r = await p.auth.checkin(getKey)
  assert.equal(r.outcome, "action_required")
  assert.equal(seen.length, 0)
})

test("checkin with stale cookie: failed + signIn expired", async () => {
  seen.length = 0
  const p = await plugin()
  const r = await p.auth.checkin(getStale)
  assert.equal(r.outcome, "failed")
  assert.equal(r.signIn, "expired")
  assert.equal(seen.filter((x) => x.url === "/api/checkin").length, 1)
})

test("usage with web cookie: balance + held card", async () => {
  seen.length = 0
  const p = await plugin()
  const u = await p.auth.usage(getCookie)
  assert.equal(u.balance, "42 积分可用，冻结 2")
  assert.equal(u.windows[0].display, "余额 42 积分，冻结 2")
  assert.match(seen.find((x) => x.url === "/v1/account/credits").headers.cookie, /vf_session=good/)
})

test("usage with api key: Bearer header + balance", async () => {
  seen.length = 0
  const p = await plugin()
  const u = await p.auth.usage(getKey)
  assert.equal(u.balance, "42 积分可用，冻结 2")
  assert.equal(seen.find((x) => x.url === "/v1/account/credits").headers.authorization, "Bearer good-key")
})

test("usage with bad api key: 401 -> error + signIn expired", async () => {
  const p = await plugin()
  const u = await p.auth.usage(getBadKey)
  assert.equal(u.signIn, "expired")
  assert.match(u.error, /失效|无效/)
})

test("usage without sign-in: error, no crash", async () => {
  const p = await plugin()
  const u = await p.auth.usage(async () => null)
  assert.match(u.error, /尚未登录/)
})

test("config hook registers provider by name only", async () => {
  const p = await plugin()
  const cfg = {}
  await p.config(cfg)
  assert.equal(cfg.provider["amd-creative-factory"].name, "AMD Creative Factory")
  assert.equal(cfg.provider["amd-creative-factory"].models, undefined)
})
