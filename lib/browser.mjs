// 独立浏览器 profile + CDP：登录完成后把 Cookie 读出来交给插件。
//
// 思路与 inkstone 等插件的 browser login 一致：
//   1. 用独立 --user-data-dir 启动本机 Chrome/Edge（不进你日常的浏览器 profile）；
//   2. --remote-debugging-port=0 让浏览器自己挑端口，端口写在 DevToolsActivePort 文件里；
//   3. 连上浏览器级 WebSocket，用 Storage.getCookies 轮询 Cookie；
//   4. 拿 Cookie 请求 /api/auth/me，能拿到 user_id 就算登录完成，关窗返回。

import { spawn } from "node:child_process"
import fs from "node:fs"
import path from "node:path"

function candidatePaths() {
  const env = process.env
  const out = []
  if (process.platform === "win32") {
    const rels = [
      ["PROGRAMFILES", "Google/Chrome/Application/chrome.exe"],
      ["PROGRAMFILES(X86)", "Google/Chrome/Application/chrome.exe"],
      ["LOCALAPPDATA", "Google/Chrome/Application/chrome.exe"],
      ["PROGRAMFILES(X86)", "Microsoft/Edge/Application/msedge.exe"],
      ["PROGRAMFILES", "Microsoft/Edge/Application/msedge.exe"],
      ["LOCALAPPDATA", "Microsoft/Edge/Application/msedge.exe"],
    ]
    for (const [k, rel] of rels) {
      if (env[k]) out.push(path.join(env[k], rel))
    }
  } else if (process.platform === "darwin") {
    out.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
    )
  } else {
    for (const name of ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge"]) {
      for (const dir of (env.PATH || "").split(path.delimiter)) {
        if (dir) out.push(path.join(dir, name))
      }
    }
  }
  return out
}

export function findBrowser() {
  const explicit = process.env.MAGPIE_CREATIVE_BROWSER
  if (explicit && fs.existsSync(explicit)) return explicit
  for (const p of candidatePaths()) {
    try {
      if (fs.existsSync(p)) return p
    } catch {
      /* ignore */
    }
  }
  return ""
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

class Cdp {
  constructor(ws) {
    this.ws = ws
    this.seq = 0
    this.pending = new Map()
    ws.addEventListener("message", (ev) => {
      let msg
      try {
        msg = JSON.parse(typeof ev.data === "string" ? ev.data : String(ev.data))
      } catch {
        return
      }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject, timer } = this.pending.get(msg.id)
        this.pending.delete(msg.id)
        clearTimeout(timer)
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)))
        else resolve(msg.result)
      }
    })
    ws.addEventListener("close", () => {
      for (const { reject, timer } of this.pending.values()) {
        clearTimeout(timer)
        reject(new Error("browser connection closed"))
      }
      this.pending.clear()
    })
  }

  send(method, params = {}, timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
      const id = ++this.seq
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`CDP ${method} timed out`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      try {
        this.ws.send(JSON.stringify({ id, method, params }))
      } catch (e) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(e)
      }
    })
  }

  close() {
    try {
      this.ws.close()
    } catch {
      /* ignore */
    }
  }
}

function connect(url, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    if (typeof WebSocket !== "function") {
      reject(new Error("this runtime has no WebSocket; Node.js 22+ or Bun is required"))
      return
    }
    const ws = new WebSocket(url)
    const timer = setTimeout(() => {
      try {
        ws.close()
      } catch {
        /* ignore */
      }
      reject(new Error("timed out connecting to the browser debugging port"))
    }, timeoutMs)
    ws.addEventListener("open", () => {
      clearTimeout(timer)
      resolve(ws)
    })
    ws.addEventListener("error", () => {
      clearTimeout(timer)
      reject(new Error("could not connect to the browser debugging port"))
    })
  })
}

function cookieHeaderFor(cookies, host) {
  const now = Date.now() / 1000
  const picked = []
  for (const c of cookies || []) {
    const domain = String(c.domain || "")
    const okDomain = domain === host || domain === "." + host || host.endsWith(domain.startsWith(".") ? domain : "." + domain)
    // 只取站点级 Cookie；/api 下的 vf_login_state 是 OAuth state，带了也没用
    if (!okDomain) continue
    if (c.path && c.path !== "/") continue
    if (c.session === false && c.expires && c.expires > 0 && c.expires < now) continue
    picked.push(`${c.name}=${c.value}`)
  }
  return picked.join("; ")
}

async function readDevToolsPort(profileDir) {
  const file = path.join(profileDir, "DevToolsActivePort")
  const deadline = Date.now() + 20000
  while (Date.now() < deadline) {
    try {
      const text = fs.readFileSync(file, "utf8")
      const [port, wsPath] = text.split(/\r?\n/).map((s) => s.trim())
      if (port && wsPath) return { port: Number(port), wsPath }
    } catch {
      /* browser still starting */
    }
    await sleep(200)
  }
  return null
}

/**
 * 打开一个专用浏览器窗口让用户登录，轮询 Cookie 直到 verify(cookieHeader) 成功。
 *
 * @param {object} opts
 * @param {string} opts.profileDir   独立浏览器 profile 的目录（持久保留）
 * @param {string} opts.startUrl     打开的第一个地址
 * @param {string} opts.cookieHost   站点 host（如 creative.oneclickamd.ai）
 * @param {(cookieHeader: string) => Promise<any>} opts.verify 用 Cookie 验证是否已登录，成功返回真值
 * @param {number} [opts.timeoutMs]
 * @param {AbortSignal} [opts.signal]
 * @returns {Promise<{ cookieHeader: string, verified: any, browser: string }>}
 */
export async function browserSignIn({ profileDir, startUrl, cookieHost, verify, timeoutMs = 300000, signal }) {
  const exe = findBrowser()
  if (!exe) {
    throw new Error("没有找到 Chrome / Edge；请安装 Chromium 系浏览器，或设置 MAGPIE_CREATIVE_BROWSER 指向浏览器可执行文件")
  }
  fs.mkdirSync(profileDir, { recursive: true })
  try {
    fs.rmSync(path.join(profileDir, "DevToolsActivePort"), { force: true })
  } catch {
    /* ignore */
  }

  const child = spawn(
    exe,
    [
      `--user-data-dir=${profileDir}`,
      "--remote-debugging-port=0",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-sync",
      "--start-maximized",
      "--new-window",
      startUrl,
    ],
    { stdio: "ignore", detached: false },
  )
  let exitInfo = null
  child.on("exit", (code, sig) => {
    exitInfo = { code, sig }
  })
  child.on("error", (e) => {
    exitInfo = { error: e }
  })

  let cdp = null
  try {
    const info = await readDevToolsPort(profileDir)
    if (!info) {
      throw new Error(
        `浏览器没有打开调试端口${exitInfo?.error ? `：${exitInfo.error.message}` : ""}` +
          `。请在终端运行「magpie plugin login amd-creative-factory」重试，或改用「粘贴 Cookie」方式登录`,
      )
    }
    const ws = await connect(`ws://127.0.0.1:${info.port}${info.wsPath}`)
    cdp = new Cdp(ws)

    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (signal?.aborted) throw Object.assign(new Error("cancelled"), { cancelled: true })
      if (exitInfo) throw new Error("窗口在登录完成前被关闭了")

      let cookies = []
      try {
        const res = await cdp.send("Storage.getCookies", {}, 8000)
        cookies = res?.cookies || []
      } catch {
        /* browser busy or closing; retry */
      }
      const header = cookieHeaderFor(cookies, cookieHost)
      if (header) {
        try {
          const ok = await verify(header)
          if (ok) return { cookieHeader: header, verified: ok, browser: exe }
        } catch {
          /* not signed in yet */
        }
      }
      await sleep(1500)
    }
    throw new Error("等待登录超时，请重试")
  } finally {
    try {
      if (cdp) await cdp.send("Browser.close", {}, 3000).catch(() => {})
    } catch {
      /* ignore */
    }
    cdp?.close()
    await sleep(300)
    try {
      if (!exitInfo) child.kill()
    } catch {
      /* ignore */
    }
  }
}
