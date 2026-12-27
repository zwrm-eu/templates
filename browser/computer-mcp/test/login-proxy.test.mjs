import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { fillCode, fillResult, HIDDEN, parseLogin, redactFiles, redactLine, spellings, startProxy } from '../login-proxy.mjs'

const LOGIN = { sites: ['https://shop.example'], username: 'hedi@example.com', password: 'a"b<c>&d e/12' }
const line = (text) => JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text }] } })

test('a password is taken out in every form it turns up in', () => {
  const hidden = spellings(LOGIN.password)
  for (const s of [LOGIN.password, encodeURIComponent(LOGIN.password), 'a&quot;b&lt;c&gt;&amp;d e/12', 'a%22b%3Cc%3E%26d+e%2F12', 'a\\"b<c>&d e/12']) {
    assert.equal(JSON.parse(redactLine(line(`x ${s} y`), hidden)).result.content[0].text, `x ${HIDDEN} y`, s)
  }
})

test('other lines pass byte for byte, and so do an envelope and an image', () => {
  assert.equal(redactLine('{"id": 1,  "result": {}}', ['secret']), '{"id": 1,  "result": {}}')
  const image = JSON.stringify({ jsonrpc: '2.0', id: 'abcd', result: { content: [{ type: 'image', data: 'xxabcdxx' }, { type: 'text', text: 'abcd' }] } })
  assert.deepEqual(JSON.parse(redactLine(image, ['abcd'])), { jsonrpc: '2.0', id: 'abcd', result: { content: [{ type: 'image', data: 'xxabcdxx' }, { type: 'text', text: HIDDEN }] } })
})

test('a request needs origins, a username and a password', () => {
  assert.deepEqual(parseLogin(JSON.stringify(LOGIN)), LOGIN)
  for (const bad of [{ sites: [] }, { sites: ['https://shop.example/login'] }, { sites: ['shop.example'] }, { username: '' }, { password: 7 }]) {
    assert.throws(() => parseLogin(JSON.stringify({ ...LOGIN, ...bad })))
  }
})

test('the code stands on its own', () => {
  assert.equal(typeof new Function(`return ${fillCode(LOGIN)}`)(), 'function')
})

test('only a status comes out of an answer', () => {
  const answer = (text, isError) => ({ result: { isError, content: [{ type: 'text', text }] } })
  assert.deepEqual(fillResult(answer('### Result\n{"status":"sent","site":"https://a.example","x":1}\n### Ran Playwright code\nsecret')), { status: 'sent', site: 'https://a.example' })
  for (const bad of [answer('### Error\nsecret', true), answer('nothing'), undefined]) assert.deepEqual(fillResult(bad), { status: 'failed' })
})

// Answers like Playwright MCP, late, and with the password in the answer.
const FAKE = `
require('node:readline').createInterface({ input: process.stdin }).on('line', (l) => {
  const m = JSON.parse(l)
  if (!m.id) return
  const code = m.params?.arguments?.code
  setTimeout(() => console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text',
    text: code ? '### Result\\n{"status":"sent"}\\n### Ran\\n' + code : 'echo ' + JSON.stringify(m.params ?? {}) }] } })), code ? 80 : 0)
})`

test('a login goes to the browser, its answer to agentd, and nothing of it to the harness', async (t) => {
  const socketPath = path.join(mkdtempSync(path.join(tmpdir(), 'login-')), 's')
  const input = new PassThrough()
  const output = new PassThrough()
  const lines = []
  createInterface({ input: output }).on('line', (l) => lines.push(l))
  const { child, server } = startProxy({ command: process.execPath, args: ['-e', FAKE], socketPath, input, output })
  t.after(() => { child.kill(); server.close() })
  await new Promise((r) => server.once('listening', r))
  assert.equal(statSync(socketPath).mode & 0o777, 0o600)
  const ask = (body) => new Promise((resolve) => {
    let text = ''
    connect(socketPath).on('data', (d) => { text += d }).on('end', () => resolve(JSON.parse(text))).write(body + '\n')
  })
  const until = async (n) => { while (lines.length < n) await new Promise((r) => setTimeout(r, 5)) }

  assert.deepEqual(await ask(JSON.stringify(LOGIN)), { status: 'no_page' })
  assert.deepEqual(await ask('{}'), { status: 'bad_request' })
  input.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n{"jsonrpc":"2.0","id":1,"method":"ping"}\n')
  await until(1)
  const signedIn = ask(JSON.stringify(LOGIN))
  await new Promise((r) => setTimeout(r, 30))
  // Sent while the login is typed in: waits its turn.
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { said: LOGIN.password } }) + '\n')
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(lines.length, 1)
  assert.deepEqual(await signedIn, { status: 'sent' })
  await until(2)
  assert.equal(JSON.parse(lines[1]).id, 2)
  assert.ok(lines[1].includes(HIDDEN))
  assert.ok(!lines.join('').includes('zwrm-login-'))
})

test('files written since the login lose the password, others stay', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'login-'))
  const file = (name, text, age = 0) => {
    writeFileSync(path.join(dir, name), text)
    if (age) utimesSync(path.join(dir, name), new Date(Date.now() - age), new Date(Date.now() - age))
    return () => readFileSync(path.join(dir, name), 'utf8')
  }
  const page = file('page.yml', 'x secret y')
  const old = file('old.yml', 'secret', 60_000)
  const image = file('a.png', 'secret')
  redactFiles(dir, ['secret'], Date.now() - 5000)
  assert.deepEqual([page(), old(), image()], [`x ${HIDDEN} y`, 'secret', 'secret'])
})
