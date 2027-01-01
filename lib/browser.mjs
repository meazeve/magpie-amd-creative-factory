// 独立浏览器 profile + CDP：登录完成后把 Cookie 读出来交给插件。
//
// 思路与 inkstone 等插件的 browser login 一致：
//   1. 用独立 --user-data-dir 启动本机 Chrome/Edge（不进你日常的浏览器 profile）；
//   2. 传输方式两选一：
//      - pipe（首选）：--remote-debugging-pipe，CDP 消息走子进程的 stdio 管道
//        （fd 3 发、fd 4 收，每条 JSON 消息以 \0 结尾）——不依赖端口和
//        DevToolsActivePort 文件，在 Magpie UI 的插件宿主里也能用；
//      - port（兜底）：--remote-debugging-port=0，端口写在 DevToolsActivePort
//        文件里，用 ws://127.0.0.1 连上（Magpie UI 宿主里这条路实测会失败）。
//   3. 连上浏览器级 CDP，用 Storage.getCookies 轮询 Cookie；
//   4. 拿 Cookie 请求 /api/auth/me，能拿到 user_id 就算登录完成，关窗返回。

import { spawn } from "node:child_process"
import fs from "node:fs"
import path from "node:path"

export function candidatePaths() {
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

// 插件宿主会给子进程注入沙箱代理（HTTP(S)_PROXY 指向本地代理）。登录窗口
// 必须和用户日常浏览器走同一条网络路径：出口 IP 不一致会被风控盯上，滑块
// 验证就永远过不去。这里剥掉继承来的代理变量，让浏览器直连。
export function browserEnv() {
  const env = { ...process.env }
  for (const k of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) delete env[k]
  return env
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

// Edge 在 Windows 上可能经兼容层自我重启，重启后的进程继承不到 CDP 管道
// 描述符，pipe 连接就会断（窗口却出现了）。这个开关禁掉该重启；非 Edge 的
// Chromium 会无害地忽略未知开关（与 inkstone #1830 同款处理）。
export const EDGE_RE = /^(?:msedge|microsoft[- ]edge)(?:\.exe)?$/i

export class CdpPipe {
  constructor(child) {
    this.input = child.stdio[3]
    this.output = child.stdio[4]
    this.seq = 0
    this.pending = new Map()
    this.buffer = ""
    this.output.setEncoding("utf8")
    this.output.on("data", (chunk) => {
      this.buffer += chunk
      let at
      while ((at = this.buffer.indexOf("\0")) !== -1) {
        const raw = this.buffer.slice(0, at).trim()
        this.buffer = this.buffer.slice(at + 1)
        if (!raw) continue
        let msg
        try {
          msg = JSON.parse(raw)
        } catch {
          continue
        }
        if (msg.id && this.pending.has(msg.id)) {
          const { resolve, reject, timer } = this.pending.get(msg.id)
          this.pending.delete(msg.id)
          clearTimeout(timer)
          if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)))
          else resolve(msg.result)
        }
      }
    })
    const closeAll = () => {
      for (const { reject, timer } of this.pending.values()) {
        clearTimeout(timer)
        reject(new Error("browser connection closed"))
      }
      this.pending.clear()
    }
    this.output.on("close", closeAll)
    this.output.on("error", closeAll)
    this.input.on("error", closeAll)
  }

  send(method, params = {}, timeoutMs = 10000, sessionId) {
    return new Promise((resolve, reject) => {
      const id = ++this.seq
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`CDP ${method} timed out`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      const msg = { id, method, params }
      if (sessionId) msg.sessionId = sessionId
      try {
        this.input.write(JSON.stringify(msg) + "\0")
      } catch (e) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(e)
      }
    })
  }

  close() {
    try {
      this.input.destroy()
    } catch {
      /* ignore */
    }
    try {
      this.output.destroy()
    } catch {
      /* ignore */
    }
  }
}

class CdpWs {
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

function connectWs(url, timeoutMs = 10000) {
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

export function cookieHeaderFor(cookies, host) {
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

function killTree(child) {
  try {
    if (process.platform === "win32" && child.pid) {
      spawn("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" })
    } else {
      child.kill()
    }
  } catch {
    /* ignore */
  }
}

// 起一次浏览器并完成整条登录等待；transport ∈ "pipe" | "port"。
// 抛 userClosed 标记的错误表示用户关了窗口（重试另一种传输没有意义）。
async function attemptSignIn({ exe, profileDir, startUrl, cookieHost, verify, timeoutMs, signal, transport }) {
  fs.mkdirSync(profileDir, { recursive: true })
  try {
    fs.rmSync(path.join(profileDir, "DevToolsActivePort"), { force: true })
  } catch {
    /* ignore */
  }

  const args = [
    `--user-data-dir=${profileDir}`,
    transport === "pipe" ? "--remote-debugging-pipe" : "--remote-debugging-port=0",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-sync",
    "--start-maximized",
    "--new-window",
    ...(transport === "pipe" && EDGE_RE.test(path.basename(exe)) ? ["--edge-skip-compat-layer-relaunch"] : []),
    startUrl,
  ]
  const child = spawn(exe, args, {
    stdio: transport === "pipe" ? ["ignore", "ignore", "ignore", "pipe", "pipe"] : "ignore",
    detached: false,
    env: browserEnv(),
  })
  let exitInfo = null
  child.on("exit", (code, sig) => {
    exitInfo = { code, sig }
  })
  child.on("error", (e) => {
    exitInfo = { error: e }
  })

  let cdp = null
  try {
    if (transport === "pipe") {
      // 握手：Chrome 启动要几秒，期间重试 Browser.getVersion
      const deadline = Date.now() + 20000
      let ok = false
      while (Date.now() < deadline) {
        if (exitInfo) {
          throw new Error(`浏览器启动后立即退出了${exitInfo.error ? `：${exitInfo.error.message}` : ""}`)
        }
        try {
          cdp = cdp || new CdpPipe(child)
          await cdp.send("Browser.getVersion", {}, 5000)
          ok = true
          break
        } catch {
          await sleep(400)
        }
      }
      if (!ok) throw new Error("CDP 调试管道握手失败")
    } else {
      const info = await readDevToolsPort(profileDir)
      if (!info) {
        throw new Error(`浏览器没有打开调试端口${exitInfo?.error ? `：${exitInfo.error.message}` : ""}`)
      }
      cdp = new CdpWs(await connectWs(`ws://127.0.0.1:${info.port}${info.wsPath}`))
    }

    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (signal?.aborted) throw Object.assign(new Error("cancelled"), { cancelled: true })
      if (exitInfo) throw Object.assign(new Error("窗口在登录完成前被关闭了"), { userClosed: true })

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
      if (!exitInfo) killTree(child)
    } catch {
      /* ignore */
    }
  }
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
  let lastErr = null
  for (const transport of ["pipe", "port"]) {
    try {
      return await attemptSignIn({ exe, profileDir, startUrl, cookieHost, verify, timeoutMs, signal, transport })
    } catch (e) {
      // 用户取消或手动关窗：换传输方式重试没有意义，直接抛
      if (e?.cancelled || e?.userClosed) throw e
      lastErr = e
    }
  }
  throw new Error(
    `${lastErr?.message || "浏览器登录失败"}。请在终端运行「magpie plugin login amd-creative-factory」重试，或改用「粘贴 Cookie」方式登录`,
  )
}
