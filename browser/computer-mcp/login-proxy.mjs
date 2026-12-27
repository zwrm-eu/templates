// Stands between the harness and Playwright MCP so that zwrm can sign the
// agent in without the agent seeing the password.
//
//   harness ── stdio ── login-proxy ── stdio ── playwright-mcp ── Chromium
//                            │
//       agentd ── unix socket┘   {sites, username, password}
//
// agentd passes on a login the control plane sends (the session tool
// use_login). It is typed into the page that is open, only where that page's
// origin is one of the login's sites, and sent off; a password still in its
// field after that is cleared, since the page's snapshot shows it. From then on
// the password is taken out of everything Playwright MCP answers.
//
// What this doesn't do: an agent with a shell on the same computer can still get
// at its own browser. It keeps the password out of the chat and from the model
// provider, and from every site but the login's.
import { spawn } from 'node:child_process'
import { chmodSync, mkdirSync, realpathSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

// One socket per session, since several run on one computer: agentd finds it by the
// session's id. Also in /etc/zwrm/browser-login.json.
export const SOCKETS = '/tmp/.zwrm-browser-login'
const MAX_REQUEST = 16 * 1024
const FILL_TIMEOUT_MS = 40_000
export const HIDDEN = '[password]'

/** The forms a password may turn up in: as it is, in a URL, in a form's body, in HTML. */
export function spellings(value) {
  const url = encodeURIComponent(value)
  const form = new URLSearchParams({ v: value }).toString().slice(2)
  const html = value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  const escaped = JSON.stringify(value).slice(1, -1)
  return [...new Set([value, url, form, html, html.replace(/"/g, '&quot;'), escaped])].sort((a, b) => b.length - a.length)
}

/** A line of JSON-RPC with every one of `hidden` taken out of its texts. */
export function redactLine(line, hidden) {
  if (!hidden.length) return line
  const inJSON = (s) => JSON.stringify(s).slice(1, -1)
  if (!hidden.some((s) => line.includes(s) || line.includes(inJSON(s)))) return line
  const clean = (v) => {
    if (typeof v === 'string') return hidden.reduce((text, s) => text.replaceAll(s, HIDDEN), v)
    if (Array.isArray(v)) return v.map(clean)
    // An image's bytes are no text.
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [clean(k), v.type === 'image' && k === 'data' ? x : clean(x)]))
    return v
  }
  let message
  try {
    message = JSON.parse(line)
  } catch {
    return hidden.reduce((text, s) => text.replaceAll(s, HIDDEN), line)
  }
  // The envelope stays as it is: a short password could be part of it.
  for (const key of ['result', 'error', 'params']) if (key in message) message[key] = clean(message[key])
  return JSON.stringify(message)
}

/** What a request must hold; throws on anything else. */
export function parseLogin(text) {
  const m = JSON.parse(text)
  const word = (v, max) => typeof v === 'string' && v !== '' && v.length <= max
  if (!Array.isArray(m?.sites) || !m.sites.length || !m.sites.every((s) => word(s, 2048) && new URL(s).origin === s)) throw new Error('sites must be origins')
  if (!word(m.username, 1024) || !word(m.password, 4096)) throw new Error('username and password are required')
  return { sites: m.sites, username: m.username, password: m.password }
}

// Runs inside Playwright MCP, on the open tab. It must stand on its own: only its
// source text is sent. Element handles belong to one document, so a page that
// navigates between the check of its origin and the typing gets nothing.
async function fillLogin(page, { sites, username, password }) {
  const usable = async (list) => {
    const out = []
    for (const h of list) if (await h.isVisible().catch(() => false) && await h.isEditable().catch(() => false)) out.push(h)
    return out
  }
  const originOf = (h) => h.evaluate(() => location.origin)
  const USERNAME = ['input[autocomplete~="username" i]', 'input[type="email"]', 'input[autocomplete~="email" i]',
    ...['user', 'login', 'email', 'mail'].flatMap((w) => [`input[name*="${w}" i]`, `input[id*="${w}" i]`])]
    .map((s) => `${s}:not([type="password"]):not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="submit"]):not([type="button"])`)
  let elsewhere = ''
  for (const frame of page.frames()) {
    let passwords, names
    try {
      passwords = await usable(await frame.$$('input[type="password"]'))
      names = []
      for (const s of USERNAME) if (!names.length) names = await usable(await frame.$$(s))
      if (!names.length && passwords.length) {
        // The text field before the password, whatever it is called.
        const before = await passwords[0].evaluateHandle((p) => [...(p.form ?? document).querySelectorAll('input:not([type]), input[type="text"], input[type="tel"]')]
          .filter((i) => i.compareDocumentPosition(p) & Node.DOCUMENT_POSITION_FOLLOWING).pop() ?? null)
        if (before.asElement()) names = await usable([before.asElement()])
      }
      if (!passwords.length && !names.length) continue
      const origin = await originOf(passwords[0] ?? names[0])
      if (!sites.includes(origin)) {
        elsewhere = elsewhere || origin
        continue
      }
      const hints = await Promise.all(passwords.map((h) => h.getAttribute('autocomplete')))
      if (hints.some((a) => /current-password/i.test(a ?? '')) && hints.some((a) => /new-password/i.test(a ?? ''))) return { status: 'password_change', site: origin }
      if (names.length) {
        const there = await names[0].inputValue()
        // Signing up, what the agent wrote there stays.
        if (there !== username && (!there || passwords.length < 2)) await names[0].fill(username, { timeout: 5000 })
      }
      for (const h of passwords) {
        if (!sites.includes(await originOf(h))) return { status: 'wrong_site', site: elsewhere }
        await h.fill(password, { timeout: 5000 })
      }
      const last = passwords.at(-1) ?? names[0]
      const button = (await last.evaluateHandle((e) => e.form?.querySelector('button[type="submit"], input[type="submit"], button:not([type])') ?? null)).asElement()
      try {
        if (button && await button.isVisible() && await button.isEnabled()) await button.click({ timeout: 5000, noWaitAfter: true })
        else await last.press('Enter', { timeout: 5000, noWaitAfter: true })
      } catch { /* the page may be gone already; what stayed is cleared below */ }
      const holds = async (h) => { try { return await h.evaluate((e) => e.isConnected && e.value !== '') } catch { return false } }
      let stayed = passwords
      for (let i = 0; stayed.length && i < 32; i++) {
        await page.waitForTimeout(250)
        const still = []
        for (const h of stayed) if (await holds(h)) still.push(h)
        stayed = still
      }
      for (const h of stayed) {
        try { await h.fill('', { timeout: 2000, force: true }) } catch { await h.evaluate((e) => { e.value = '' }).catch(() => {}) }
      }
      if (!passwords.length) await page.waitForTimeout(1500)
      return { status: passwords.length ? 'sent' : 'username_sent', site: origin, stayed: stayed.length > 0 }
    } catch (err) {
      // Never leaves a typed password behind, nor says what went wrong in words
      // that could hold it.
      for (const h of passwords ?? []) await h.evaluate((e) => { e.value = '' }).catch(() => {})
      return { status: 'failed' }
    }
  }
  return elsewhere ? { status: 'wrong_site', site: elsewhere } : { status: 'no_form' }
}

export const fillCode = (login) => `async (page) => { ${fillLogin.toString()}; return await fillLogin(page, ${JSON.stringify(login)}) }`

/** The object fillLogin returned, out of Playwright MCP's Markdown answer. */
export function fillResult(message) {
  const text = message?.result?.content?.find((c) => c.type === 'text')?.text ?? ''
  const found = !message?.result?.isError && /### Result\n([\s\S]*?)(?:\n### |$)/.exec(text)
  try {
    const { status, site, stayed } = JSON.parse(found[1])
    if (typeof status === 'string') return { status, ...(site ? { site } : {}), ...(stayed ? { stayed } : {}) }
  } catch { /* below */ }
  return { status: 'failed' }
}

export function startProxy({ command, args, socketPath, input = process.stdin, output = process.stdout, env = process.env }) {
  const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'inherit'], env })
  const hidden = []
  const own = new Map()
  let ready = false
  let held = null // the harness's lines while a login is being typed in
  let queue = Promise.resolve()
  let n = 0
  const toChild = (line) => child.stdin.write(line + '\n')

  createInterface({ input }).on('line', (line) => {
    if (held) return held.push(line)
    toChild(line)
    if (line.includes('notifications/initialized')) ready = true
  }).on('close', () => child.stdin.end())
  createInterface({ input: child.stdout }).on('line', (line) => {
    if (own.size && line.includes('zwrm-login-')) {
      try {
        const m = JSON.parse(line)
        const done = own.get(m.id)
        if (done) return done(m)
      } catch { /* not one of ours */ }
    }
    output.write(redactLine(line, hidden) + '\n')
  })
  child.stdin.on('error', () => {})

  async function signIn(login) {
    if (!ready) return { status: 'no_page' }
    for (const s of spellings(login.password)) if (!hidden.includes(s)) hidden.push(s)
    hidden.sort((a, b) => b.length - a.length)
    held = []
    const id = `zwrm-login-${++n}`
    let timer
    try {
      const answer = await new Promise((resolve) => {
        own.set(id, resolve)
        timer = setTimeout(resolve, FILL_TIMEOUT_MS)
        toChild(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'browser_run_code_unsafe', arguments: { code: fillCode(login) } } }))
      })
      return fillResult(answer)
    } finally {
      clearTimeout(timer)
      // A late answer is still ours, and holds the code with the password.
      own.set(id, () => own.delete(id))
      const lines = held
      held = null
      lines.forEach(toChild)
    }
  }

  if (!socketPath) return { child }
  const server = createServer((conn) => {
    let text = ''
    conn.setEncoding('utf8')
    conn.on('error', () => {})
    conn.on('data', (chunk) => {
      text += chunk
      if (text.length > MAX_REQUEST) return conn.destroy()
      if (!text.includes('\n')) return
      const line = text.slice(0, text.indexOf('\n'))
      conn.removeAllListeners('data')
      let login
      try {
        login = parseLogin(line)
      } catch {
        return conn.end('{"status":"bad_request"}\n')
      }
      queue = queue.then(() => signIn(login)).catch(() => ({ status: 'failed' })).then((r) => { conn.end(JSON.stringify(r) + '\n') })
    })
  })
  server.on('error', (err) => console.error(`login-proxy: no sign-ins: ${err.message}`))
  // A session's newest browser is the one to sign in on; an older one's socket has no name left.
  mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 })
  rmSync(socketPath, { force: true })
  const mask = process.umask(0o177)
  server.listen(socketPath, () => { process.umask(mask); chmodSync(socketPath, 0o600) })
  return { child, server }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, ...args] = process.argv.slice(2)
  // An agentd that names no session sends no logins either.
  const id = process.env.ZWRM_SESSION_ID
  const { child } = startProxy({ command, args, socketPath: /^[\w-]{1,64}$/.test(id ?? '') ? path.join(SOCKETS, `${id}.sock`) : undefined })
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => child.kill(signal))
  child.on('error', (err) => { console.error(`login-proxy: ${err.message}`); process.exit(1) })
  child.on('exit', (code, signal) => process.exit(signal ? 1 : code ?? 1))
}
