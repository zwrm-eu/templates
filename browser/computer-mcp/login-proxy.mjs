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
// the password is taken out of everything Playwright MCP answers and writes to files.
//
// What this doesn't do: an agent with a shell on the same computer can still get
// at its own browser. It keeps the password out of the chat and from the model
// provider, and from every site but the login's.
import { spawn } from 'node:child_process'
import { chmodSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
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

const TEXT_FILE = /\.(ya?ml|md|txt|log|json|html?|csv|js)$/i
const MAX_TEXT_FILE = 20 * 1024 * 1024

/** Takes `hidden` out of the text files Playwright MCP wrote since `since`: it answers
 *  with a link to a page's snapshot, and a tool can be told a file name. */
export function redactFiles(dir, hidden, since, linked = []) {
  let names = []
  try {
    names = readdirSync(dir, { recursive: true }).map((name) => path.join(dir, name))
  } catch { /* nothing written yet */ }
  for (const file of new Set([...names, ...linked])) {
    try {
      const st = statSync(file)
      if (!TEXT_FILE.test(file) || !st.isFile() || st.mtimeMs < since || st.size > MAX_TEXT_FILE) continue
      const text = readFileSync(file, 'utf8')
      const clean = hidden.reduce((t, s) => t.replaceAll(s, HIDDEN), text)
      if (clean !== text) writeFileSync(file, clean)
    } catch { /* gone, or not ours to read */ }
  }
}

/** The files an answer links to. */
const linksIn = (line) => [...line.matchAll(/\]\(([^()"\\]+)\)/g)].map((m) => path.resolve(m[1]))

/** What a request must hold; throws on anything else. */
export function parseLogin(text) {
  const m = JSON.parse(text)
  const word = (v, max) => typeof v === 'string' && v !== '' && v.length <= max
  if (!Array.isArray(m?.sites) || !m.sites.length || !m.sites.every((s) => word(s, 2048) && new URL(s).origin === s)) throw new Error('sites must be origins')
  if (!word(m.username, 1024) || !word(m.password, 4096)) throw new Error('username and password are required')
  return { sites: m.sites, username: m.username, password: m.password }
}

// Runs inside Playwright MCP, on the open tab. It must stand on its own: only its
// source text is sent.
//
// The page may be hostile. Nothing it could answer itself decides where a password goes:
// the origin comes from the browser (frame.url()), and fields and attributes are read
// by Playwright in a world of its own, never with evaluate(), whose code the page can
// replace. Element handles belong to one document, so a page that navigates between the
// check of its origin and the typing gets nothing.
async function fillLogin(page, { sites, username, password }) {
  const originIn = (url) => /^https?:\/\/[^/?#\\]+/i.exec(url)?.[0].toLowerCase().replace(/^(https:.*):443$|^(http:.*):80$/, '$1$2') ?? ''
  const attr = async (h, name) => (await h.getAttribute(name)) ?? ''
  const usable = async (h) => await h.isVisible().catch(() => false) && await h.isEditable().catch(() => false)
  const TEXT = ['', 'text', 'email', 'tel']
  const NAMED = /user|login|e-?mail|identifier|account/i

  /** The usable fields in `root`, in the page's order. */
  const fieldsOf = async (root, selector) => {
    const out = []
    for (const h of await root.$$(selector)) {
      if (!await usable(h)) continue
      const type = (await attr(h, 'type')).toLowerCase()
      if (type !== 'password' && !TEXT.includes(type)) continue
      out.push({ h, type, hint: (await attr(h, 'autocomplete')).toLowerCase(), name: `${await attr(h, 'name')} ${await attr(h, 'id')}`, value: await h.inputValue() })
    }
    return out
  }
  /** Where a form sends what is in it, '' where that can't be told. */
  const targetOf = async (frame, form, button) => {
    const here = originIn(frame.url())
    const resolve = (raw, base) => {
      const to = raw.replace(/[\t\n\r]/g, '').trim()
      if (/^https?:\/\//i.test(to)) return originIn(to)
      if (/^[\\/]{2}/.test(to)) return originIn(`${/^\w+:/.exec(base)?.[0]}//${to.slice(2)}`)
      return /^(?!javascript:)[a-z][a-z0-9+.-]*:/i.test(to) ? '' : base
    }
    const action = (button && await attr(button, 'formaction')) || (form && await attr(form, 'action')) || ''
    if (!action) return here // the page's own address, whatever its <base>
    const base = await frame.$('base[href]')
    return resolve(action, base ? resolve(await attr(base, 'href'), here) : here)
  }
  const buttonOf = async (form) => {
    for (const s of ['button[type="submit" i], input[type="submit" i], input[type="image" i]', 'button:not([type])']) {
      for (const h of form ? await form.$$(s) : []) if (await h.isVisible() && await h.isEnabled()) return h
    }
    return null
  }

  // Every form there is, and what is in none.
  const forms = []
  for (const frame of page.frames()) {
    try {
      for (const form of await frame.$$('form')) forms.push({ frame, form, fields: await fieldsOf(form, 'input') })
      forms.push({ frame, form: null, fields: await fieldsOf(frame, 'input:not(form *)') })
    } catch { /* gone meanwhile */ }
  }
  let elsewhere = ''
  const here = forms.filter((f) => {
    const origin = originIn(f.frame.url())
    if (sites.includes(origin)) return true
    if (f.fields.some((x) => x.type === 'password')) elsewhere = elsewhere || origin
    return false
  })
  const withPassword = here.filter((f) => f.fields.some((x) => x.type === 'password')).map((f) => {
    const passwords = f.fields.filter((x) => x.type === 'password')
    const current = passwords.some((x) => x.hint.includes('current-password'))
    const fresh = passwords.some((x) => x.hint.includes('new-password'))
    return { ...f, passwords, change: (current && fresh) || passwords.length > 2, signup: !current && (fresh || passwords.length > 1),
      // The form the agent has filled in is the one it means; else the one for signing in.
      rank: (f.fields.some((x) => x.type !== 'password' && x.value.trim()) ? 4 : 0) + (current ? 2 : 0) + (!fresh && passwords.length === 1 ? 1 : 0) }
  }).sort((a, b) => b.rank - a.rank)
  let chosen = withPassword.find((f) => !f.change) ?? withPassword[0]
  if (chosen?.change) return { status: 'password_change', site: originIn(chosen.frame.url()) }
  if (!chosen) {
    // A page that asks for the username first. An address alone may be for a newsletter.
    const signIn = /log-?_?in|sign-?_?(in|up)|auth|sso|session|account|identity|password|register/i
    const signInHost = /^https?:\/\/(log-?in|sign-?in|auth|sso|accounts?|idp?)\./i
    for (const f of here) {
      const about = f.form ? `${await attr(f.form, 'action')} ${await attr(f.form, 'id')} ${await attr(f.form, 'class')} ${await attr(f.form, 'name')}` : ''
      if (/newsletter|subscri|search/i.test(about)) continue
      const name = f.fields.find((x) => x.hint.includes('username')) ?? f.fields.find((x) => /user|login|identifier/i.test(x.name)) ??
        (signIn.test(about) || signInHost.test(f.frame.url()) || signIn.test(f.frame.url().replace(/^\w+:\/\/[^/]*/, '')) ? f.fields.find((x) => x.type === 'email' || NAMED.test(x.name)) : undefined)
      if (name) { chosen = { ...f, passwords: [], name }; break }
    }
  }
  if (!chosen) return elsewhere ? { status: 'wrong_site', site: elsewhere } : { status: 'no_form' }

  const { frame, form, fields, passwords, signup } = chosen
  const origin = originIn(frame.url())
  try {
    const button = await buttonOf(form)
    const target = await targetOf(frame, form, button)
    if (!sites.includes(target)) return { status: 'wrong_target', site: target || origin }
    const before = passwords.length ? fields.slice(0, fields.indexOf(passwords[0])).filter((x) => x.type !== 'password') : []
    const others = fields.filter((x) => x.type !== 'password')
    const name = chosen.name ?? others.find((x) => x.hint.includes('username')) ?? others.find((x) => x.type === 'email' || x.hint.includes('email')) ??
      others.find((x) => NAMED.test(x.name)) ?? before.at(-1)
    // Signing up, what the agent wrote stays.
    if (name && name.value !== username && !(signup && (name.value || others.some((x) => x.value === username)))) await type(name.h, username)
    for (const { h } of passwords) await type(h, password)
    try {
      if (button) await button.click({ timeout: 5000, noWaitAfter: true })
      else await (passwords.at(-1) ?? name).h.press('Enter', { timeout: 5000, noWaitAfter: true })
    } catch { /* the page may be gone already; what stayed is cleared below */ }
    const holds = async (h) => { try { return await h.isVisible() && await h.inputValue({ timeout: 1000 }) !== '' } catch { return false } }
    let stayed = passwords
    for (let i = 0; stayed.length && i < 32; i++) {
      await page.waitForTimeout(250)
      const still = []
      for (const p of stayed) if (await holds(p.h)) still.push(p)
      stayed = still
    }
    await clear()
    if (!passwords.length) await page.waitForTimeout(1500)
    return { status: passwords.length ? 'sent' : 'username_sent', site: origin, stayed: stayed.length > 0 }
  } catch (err) {
    // Never leaves a typed password behind, nor says what went wrong in words that
    // could hold it.
    await clear()
    return { status: 'failed' }
  }

  async function type(h, text) {
    if (!sites.includes(originIn(frame.url()))) throw new Error('the page moved on')
    await put(h, text)
  }
  async function clear() {
    for (const { h } of passwords) {
      await put(h, '').catch(() => {})
    }
  }
  // Into the field itself. Playwright's fill() types into whatever has the focus, and a
  // page around the login's frame can take that.
  async function put(h, text) {
    await h.evaluate((e, value) => {
      e.focus()
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(e, value)
      e.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true }))
      e.dispatchEvent(new Event('change', { bubbles: true }))
    }, text)
  }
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
  const outputDir = args.includes('--output-dir') ? args[args.indexOf('--output-dir') + 1] : ''
  let since = 0
  const own = new Map()
  let ready = false
  let held = null // the harness's lines while a login is being typed in
  let queue = Promise.resolve()
  let n = 0
  const toChild = (line) => child.stdin.write(line + '\n')

  createInterface({ input }).on('line', (line) => {
    if (held) {
      // An answer to what Playwright MCP asked (roots/list, before its first tool) is
      // what it waits for; everything else waits for the login.
      let m
      try { m = JSON.parse(line) } catch { /* waits */ }
      if (m?.id === undefined || m.method) return held.push(line)
    }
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
    if (hidden.length && outputDir) redactFiles(outputDir, hidden, since, linksIn(line))
    output.write(redactLine(line, hidden) + '\n')
  })
  child.stdin.on('error', () => {})

  async function signIn(login) {
    if (!ready) return { status: 'no_page' }
    since ||= Date.now() - 1000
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
      // Nobody waits any more for one whose turn came too late.
      let gone = false
      conn.on('close', () => { gone = true })
      queue = queue.then(() => (gone ? { status: 'failed' } : signIn(login))).catch(() => ({ status: 'failed' })).then((r) => { conn.end(JSON.stringify(r) + '\n') })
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
