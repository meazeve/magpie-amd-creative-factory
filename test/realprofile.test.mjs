// realprofile：日常浏览器 profile 的定位逻辑 + 一次真实的 CDP 读 Cookie 冒烟测试。
// 冒烟测试用临时目录 + 无头模式，绝不碰用户的日常浏览器配置。

import test from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { findBrowser } from "../lib/browser.mjs"
import { userDataFor, lastUsedProfile, realProfileCandidates, readSiteCookies } from "../lib/realprofile.mjs"

test("userDataFor maps Chrome and Edge executables, nothing else", () => {
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local")
  assert.equal(userDataFor("C:/Program Files/Google/Chrome/Application/chrome.exe"), path.join(local, "Google", "Chrome", "User Data"))
  assert.equal(userDataFor("C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"), path.join(local, "Microsoft", "Edge", "User Data"))
  assert.equal(userDataFor("C:/Program Files/BraveSoftware/Brave.exe"), "")
  assert.equal(userDataFor(""), "")
})

test("lastUsedProfile reads Local State and falls back to Default", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-rp-ls-"))
  try {
    assert.equal(lastUsedProfile(dir), "Default")
    fs.writeFileSync(path.join(dir, "Local State"), JSON.stringify({ profile: { last_used: "Profile 3" } }))
    assert.equal(lastUsedProfile(dir), "Profile 3")
    fs.writeFileSync(
      path.join(dir, "Local State"),
      JSON.stringify({ profile: { last_active_profiles: ["Profile 1", "Profile 7"] } }),
    )
    assert.equal(lastUsedProfile(dir), "Profile 7")
    fs.writeFileSync(path.join(dir, "Local State"), "not json at all")
    assert.equal(lastUsedProfile(dir), "Default")
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("realProfileCandidates only lists browsers with an existing daily profile", () => {
  if (process.platform !== "win32") return
  const saved = process.env.LOCALAPPDATA
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-rp-cand-"))
  try {
    process.env.LOCALAPPDATA = dir
    // 没有任何日常目录：候选为空
    assert.deepEqual(realProfileCandidates(), [])
    // 造一个 Chrome 日常目录（exe 走真实的 Program Files 安装）
    const ud = path.join(dir, "Google", "Chrome", "User Data")
    fs.mkdirSync(ud, { recursive: true })
    fs.writeFileSync(path.join(ud, "Local State"), JSON.stringify({ profile: { last_used: "Profile 9" } }))
    const list = realProfileCandidates()
    assert.ok(list.length >= 1)
    assert.match(list[0].exe, /chrome\.exe$/i)
    assert.equal(list[0].profileName, "Profile 9")
  } finally {
    process.env.LOCALAPPDATA = saved
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("readSiteCookies picks up a cookie over the debugging pipe end to end", { timeout: 120000 }, async () => {
  const exe = findBrowser()
  if (!exe || !fs.existsSync(exe)) {
    test.skip("no Chromium browser installed")
    return
  }
  // 本地 HTTP 服务：访问即种 Cookie
  const srv = http.createServer((req, res) => {
    res.setHeader("Set-Cookie", "magpie_probe=1; Path=/")
    res.end("ok")
  })
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve))
  const port = srv.address().port
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-rp-e2e-"))
  try {
    const { cookieHeader, verified } = await readSiteCookies({
      exe,
      userData: tmp,
      startUrl: `http://127.0.0.1:${port}/`,
      cookieHost: "127.0.0.1",
      timeoutMs: 60000,
      headless: true, // 测试专用：无头 + 临时目录，绝不碰日常配置
      killOnDone: true, // 测试专用：结束测试拉起的浏览器
      verify: async (header) => (header.includes("magpie_probe=1") ? { ok: true } : null),
    })
    assert.match(cookieHeader, /magpie_probe=1/)
    assert.deepEqual(verified, { ok: true })
  } finally {
    srv.close()
    // taskkill 异步生效，浏览器可能还锁着文件：重试几轮再放弃
    for (let i = 0; i < 8; i++) {
      try {
        fs.rmSync(tmp, { recursive: true, force: true })
        break
      } catch {
        await new Promise((r) => setTimeout(r, 1000))
      }
    }
  }
})
