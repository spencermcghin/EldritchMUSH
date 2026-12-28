/**
 * telegraph-quest-3.mjs — T3 journal modal retry (+ leftover cleanup).
 * Accept Festival of Lights, open journal via `quest` (diagnose OOB) and
 * via the Quest Journal button fallback, verify locked steps, screenshot,
 * abandon, and strip the rat_company_descent leftover from run 3.
 */
import { chromium } from 'playwright'
import path from 'node:path'
import fs from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const SHOT_DIR = path.join(__dirname, 'screenshots')
const AUTH = path.join(__dirname, 'auth-uat.json')
const URL = 'https://uat.eldritchmush.com'
const CHAR = 'Spencer'

const frames = []
const consoleErrors = []
const results = []
const shots = []

function log(s) { console.log(s) }
function lastFrames(n = 12) { return frames.slice(-n).map(f => f.text).join('\n') }
function stripEcho(f) { return f.split(/\n|<br\s*\/?>/i).filter(l => !/(&gt;|>){3}/.test(l)).join('\n') }

function findSince(idx, pattern) {
  const re = pattern instanceof RegExp ? pattern : new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
  for (let i = idx; i < frames.length; i++) {
    const body = stripEcho(frames[i].text)
    if (re.test(body)) return { i, text: body, t: frames[i].t }
  }
  return null
}

async function waitFor(page, sinceIdx, pattern, timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const hit = findSince(sinceIdx, pattern)
    if (hit) return hit
    await page.waitForTimeout(250)
  }
  return null
}

const FLUSH_SHIM = "import sys as _ss; _ss.stdout.flush = (lambda *a: None); _ss.stderr.flush = (lambda *a: None); "

async function send(page, cmd, settle = 700) {
  if (cmd.startsWith('@py ')) cmd = '@py ' + FLUSH_SHIM + cmd.slice(4)
  const input = page.locator('.cmd-input').first()
  await input.click()
  await input.fill(cmd)
  await input.press('Enter')
  await page.waitForTimeout(settle)
}

async function snap(page, name) {
  await fs.mkdir(SHOT_DIR, { recursive: true })
  const p = path.join(SHOT_DIR, `uat-telq-${name}.png`)
  await page.screenshot({ path: p })
  shots.push(p)
  log(`  [SHOT] ${p}`)
  return p
}

function clean(s) {
  return (s || '').replace(/<[^>]+>/g, ' ').replace(/\|\[?[0-9a-zA-Z\/]{1,3}/g, '').replace(/\s+/g, ' ').trim()
}

async function pyStep(page, note, mark, code, timeout = 10000) {
  const i = frames.length
  await send(page, `@py ${code}`)
  const hit = await waitFor(page, i, mark, timeout)
  if (hit) return clean(hit.text)
  note(`[${mark}] NO ECHO. Recent: ` + clean(lastFrames(6)).slice(0, 500))
  return null
}

async function main() {
  const browser = await chromium.launch({ headless: true })
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 }, storageState: AUTH })
  const page = await ctx.newPage()
  page.on('pageerror', (e) => consoleErrors.push(`pageerror: ${e.message}`))
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(`console.error: ${m.text()}`) })
  page.on('websocket', (ws) => {
    ws.on('framereceived', (d) => {
      const raw = typeof d.payload === 'string' ? d.payload : ''
      const t = Date.now()
      try {
        const j = JSON.parse(raw)
        if (Array.isArray(j) && j[0] === 'text') frames.push({ t, text: String(j[1]) })
        else frames.push({ t, text: raw })
      } catch { frames.push({ t, text: raw }) }
    })
  })

  log(`→ ${URL}`)
  await page.goto(URL, { waitUntil: 'domcontentloaded' })
  const winner = await Promise.race([
    page.locator('.cmd-sidebar').first().waitFor({ state: 'visible', timeout: 25000 }).then(() => 'game').catch(() => null),
    page.locator('.charsel-screen').first().waitFor({ state: 'visible', timeout: 25000 }).then(() => 'charsel').catch(() => null),
  ])
  if (!winner) { log('FATAL: login failed.'); await browser.close(); process.exit(2) }
  if (winner === 'charsel') {
    await page.locator('.status-label.connected').first().waitFor({ state: 'visible', timeout: 15000 }).catch(() => {})
    await page.waitForTimeout(500)
    await page.locator('.charsel-screen .charsel-card', { hasText: CHAR }).first().click()
    await page.waitForSelector('.cmd-sidebar', { timeout: 15000 })
  }
  await page.waitForTimeout(1200)

  const T = async (name, fn) => {
    log(`\n===== ${name} =====`)
    const r = { test: name, verdict: 'PASS', notes: [] }
    results.push(r)
    const note = (s) => { r.notes.push(s); log(`  ${s}`) }
    const fail = (s) => { r.verdict = 'FAIL'; note(`FAIL: ${s}`) }
    const partial = (s) => { if (r.verdict === 'PASS') r.verdict = 'PARTIAL'; note(`PARTIAL: ${s}`) }
    try { await fn({ note, fail, partial }) }
    catch (e) { r.verdict = 'FAIL'; note(`EXCEPTION: ${e.message}`) }
  }

  await T('T3-journal-retry', async ({ note, fail, partial }) => {
    // go to Branwyn and accept Festival of Lights
    await send(page, '@tel Stag Hall Courtyard', 1800)
    await send(page, 'quest accept The Festival of Lights', 1500)
    let r = await pyStep(page, note, 'MARK_ACC', `print('MARK_ACC ' + str('festival_of_lights' in (me.db.quests or {})))`)
    if (!r || !/MARK_ACC True/.test(r)) { fail('festival not accepted: ' + (r || '')); return }
    note('festival_of_lights accepted')

    // attempt 1: `quest` should auto-open the modal via OOB
    let i = frames.length
    await send(page, 'quest', 800)
    const oob = await waitFor(page, i, /quest_journal_open/, 6000)
    note('quest_journal_open OOB frame received: ' + !!oob)
    let modal = await page.locator('.qj-modal').first().waitFor({ state: 'visible', timeout: 6000 }).then(() => true).catch(() => false)
    note('modal visible after `quest`: ' + modal)
    if (!modal) {
      partial('`quest` did not pop the modal — falling back to Quest Journal button')
      const btn = page.locator('button.char-action-btn', { hasText: 'Quest Journal' }).first()
      if (await btn.count()) {
        await btn.click()
        modal = await page.locator('.qj-modal').first().waitFor({ state: 'visible', timeout: 6000 }).then(() => true).catch(() => false)
        note('modal visible after button click: ' + modal)
      } else note('Quest Journal button not found in CharacterStatus')
    }
    if (!modal) { fail('journal modal unreachable by both paths'); return }

    await page.waitForTimeout(1500)
    const cards = await page.evaluate(() => [...document.querySelectorAll('.qj-card')].map(c => ({
      title: c.querySelector('.qj-card-title')?.innerText || '',
      objs: [...c.querySelectorAll('.qj-obj')].map(o => ({
        locked: o.classList.contains('locked'),
        opacity: getComputedStyle(o).opacity,
        tick: o.querySelector('.qj-obj-tick')?.innerText || '',
        desc: o.querySelector('.qj-obj-desc')?.innerText || '',
        count: o.querySelector('.qj-obj-count')?.innerText || '',
      })),
    })))
    await snap(page, 't3-journal-locked')
    const card = cards.find(c => /festival/i.test(c.title))
    if (!card) { fail('Festival card not rendered. Cards: ' + JSON.stringify(cards.map(c => c.title))); }
    else {
      note(`card "${card.title}":`)
      card.objs.forEach(o => note(`  ${o.locked ? 'LOCKED' : 'open  '} tick='${o.tick}' count='${o.count}' opacity=${o.opacity} :: ${o.desc.slice(0, 55)}`))
      const locked = card.objs.filter(o => o.locked)
      if (!locked.length) fail('NO locked steps rendered')
      else {
        const bad = locked.filter(o => o.tick !== '🔒' || o.count !== 'later' || parseFloat(o.opacity) > 0.6)
        if (bad.length) fail('locked steps misrendered: ' + JSON.stringify(bad))
        else note(`${locked.length} locked steps show 🔒 + "later" + dimmed (opacity ${locked[0].opacity}): OK`)
      }
    }
    await page.keyboard.press('Escape')
    await page.waitForTimeout(600)

    // cleanup: abandon festival + strip rat_company_descent leftover from run 3
    await send(page, 'quest abandon The Festival of Lights', 1200)
    r = await pyStep(page, note, 'MARK_CLEAN',
      `d = dict(me.db.quests or {}); d.pop('festival_of_lights', None); d.pop('rat_company_descent', None); me.db.quests = d; print('MARK_CLEAN ' + str(list((me.db.quests or {}).keys())))`)
    if (r && !/festival_of_lights|rat_company_descent/.test(r)) note('CLEANUP confirmed — quest keys now: ' + r.replace(/.*MARK_CLEAN/, ''))
    else fail('CLEANUP incomplete: ' + (r || 'no echo'))
    await send(page, '@tel Mystvale Square', 1500)
    note('parked at Mystvale Square')
  })

  await browser.close()

  log('\n\n========== VERDICTS ==========')
  for (const r of results) log(`${r.verdict.padEnd(8)} ${r.test}`)
  log('\n========== CONSOLE ERRORS ==========')
  if (!consoleErrors.length) log('(none)')
  else consoleErrors.slice(0, 40).forEach((e) => log('  ' + e))
  log('\n========== SCREENSHOTS ==========')
  shots.forEach((s) => log('  ' + s))
  process.exit(results.some((r) => r.verdict === 'FAIL') ? 1 : 0)
}

main().catch((e) => { console.error('FATAL', e); process.exit(2) })
