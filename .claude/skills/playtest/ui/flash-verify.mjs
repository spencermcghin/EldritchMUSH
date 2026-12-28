/**
 * flash-verify.mjs — UAT live verify of damage hit-flash.
 * Server emits `damage_taken` OOB → client mounts div.damage-flash (380ms,
 * '.absorbed' variant when armor absorbed the hit).
 *
 * Run: node flash-verify.mjs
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
const rawFrames = []
const consoleErrors = []
const shots = []

function log(s) { console.log(s) }
function lastFrames(n = 10) { return frames.slice(-n).map(f => f.text).join('\n') }
function isEcho(f) { return /^(\s|<[^>]+>)*(&gt;|>){3}/.test(f) || f.includes('&gt;&gt;&gt;') }

function findSince(idx, pattern) {
  const re = pattern instanceof RegExp ? pattern : new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
  for (let i = idx; i < frames.length; i++) {
    if (isEcho(frames[i].text)) continue
    if (re.test(frames[i].text)) return { i, text: frames[i].text, t: frames[i].t }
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
  const p = path.join(SHOT_DIR, `uat-flash-${name}.png`)
  await page.screenshot({ path: p })
  shots.push(p)
  log(`  [SHOT] ${p}`)
  return p
}

function clean(s) {
  return (s || '').replace(/<[^>]+>/g, ' ').replace(/\|\[?[0-9a-zA-Z\/]{1,3}/g, '').replace(/\s+/g, ' ', ).trim()
}

function damageTakenFrames(sinceRawIdx = 0) {
  const out = []
  for (let i = sinceRawIdx; i < rawFrames.length; i++) {
    if (rawFrames[i].raw.includes('damage_taken')) out.push({ t: rawFrames[i].t, raw: rawFrames[i].raw })
  }
  return out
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
      rawFrames.push({ t, raw })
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
    const card = page.locator('.charsel-screen .charsel-card', { hasText: CHAR }).first()
    if (!(await card.count())) { log(`FATAL: no character card '${CHAR}'`); await browser.close(); process.exit(2) }
    await card.click()
    await page.waitForSelector('.cmd-sidebar', { timeout: 15000 })
  }
  await page.waitForTimeout(1200)
  await snap(page, '00-logged-in')

  let verdict = 'PASS'
  const notes = []
  const note = (s) => { notes.push(s); log('  ' + s) }
  const fail = (s) => { verdict = 'FAIL'; note('FAIL: ' + s) }

  // ---- 1. Safety setup ----
  let i = frames.length
  await send(page, `@py me.db.body = 10; me.db.total_body = 10; me.db.bleed_points = 3; me.db.death_points = 3; print('MARK_SETUP', me.db.body, me.db.total_body, me.db.av)`)
  const su = await waitFor(page, i, 'MARK_SETUP')
  if (!su) { fail('no setup echo: ' + clean(lastFrames(4))); }
  else note('safety HP set: ' + clean(su.text).slice(0, 120))

  // ---- 2. Install DOM observer BEFORE combat ----
  await page.evaluate(() => {
    window.__flashLog = []
    const obs = new MutationObserver((muts) => {
      for (const m of muts) {
        for (const n of m.addedNodes) {
          if (n.nodeType !== 1) continue
          if (n.classList && n.classList.contains('damage-flash')) {
            window.__flashLog.push({ time: Date.now(), className: n.className })
          }
          // in case it mounts nested
          if (n.querySelectorAll) {
            n.querySelectorAll('.damage-flash').forEach((el) => {
              window.__flashLog.push({ time: Date.now(), className: el.className })
            })
          }
        }
      }
    })
    obs.observe(document.body, { childList: true, subtree: true })
    window.__flashObs = obs
  })
  note('MutationObserver installed (window.__flashLog)')

  // ---- 3. Travel to safe room, preclear, walk in ----
  i = frames.length
  await send(page, '@tel The Mine — Low Passage', 1500)
  let ok = await waitFor(page, i, /Low Passage/i, 5000)
  if (!ok) {
    i = frames.length
    await send(page, `@py from evennia.utils.search import search_object; rs=[r for r in search_object('The Mine — Low Passage') if hasattr(r,'exits')]; print('MARK_DBREF', rs[0].dbref if rs else 'NONE')`)
    const h = await waitFor(page, i, /MARK_DBREF/)
    const m = h && h.text.match(/MARK_DBREF\s+(#\d+)/)
    if (m) { i = frames.length; await send(page, `@tel ${m[1]}`, 1500); ok = await waitFor(page, i, /Low Passage/i, 5000) }
  }
  if (!ok) { fail('could not reach Low Passage: ' + clean(lastFrames(5)).slice(0, 300)) }
  else note('arrived: The Mine — Low Passage')

  i = frames.length
  await send(page, `@py from evennia.utils.search import search_object; rs=[r for r in search_object('The Mine — Main Chamber') if hasattr(r,'exits')]; r=rs[0]; r.ndb.threat_warned_until=0; (r.db.combat_loop or []).clear() if r.db.combat_loop else None; [setattr(o.ndb,'engage_pending',False) for o in r.contents if o.db.is_npc]; print('MARK_PRECLEAR', len([o for o in r.contents if o.db.is_aggressive]))`)
  const pre = await waitFor(page, i, 'MARK_PRECLEAR')
  note(pre ? 'main chamber precleared: ' + clean(pre.text).slice(-50) : 'WARN: preclear no echo')

  const rawIdxBeforeCombat = rawFrames.length
  i = frames.length
  await send(page, 'deeper', 400)
  const warn = await waitFor(page, i, /breath to act/i, 8000)
  note(warn ? 'telegraph warning seen' : 'WARN: no telegraph warning (hostiles may engage anyway)')

  // ---- 4. Wait up to 75s polling for .damage-flash every 50ms; screenshot the instant one exists ----
  note('waiting for attacks; polling .damage-flash every 50ms...')
  const deadline = Date.now() + 75000
  let flashShots = 0
  while (Date.now() < deadline) {
    const present = await page.evaluate(() => {
      const el = document.querySelector('.damage-flash')
      return el ? el.className : null
    }).catch(() => null)
    if (present && flashShots < 3) {
      flashShots++
      await snap(page, `flash-caught-${flashShots}-${present.includes('absorbed') ? 'absorbed' : 'plain'}`)
    }
    // stop early once we have at least 2 damage events + flashes logged and one screenshot
    const dmgCount = damageTakenFrames(rawIdxBeforeCombat).length
    if (dmgCount >= 2 && flashShots >= 1 && Date.now() > deadline - 45000) break
    await new Promise((r) => setTimeout(r, 50))
  }

  const dmgEvents = damageTakenFrames(rawIdxBeforeCombat)
  const flashLog = await page.evaluate(() => window.__flashLog || [])
  note(`damage_taken OOB frames: ${dmgEvents.length}`)
  dmgEvents.forEach((e, k) => note(`  dmg[${k}] t=${e.t} ${e.raw.slice(0, 200)}`))
  note(`.damage-flash mounts: ${flashLog.length}`)
  flashLog.forEach((f, k) => note(`  flash[${k}] t=${f.time} class="${f.className}"`))
  note(`flash screenshots captured: ${flashShots}`)
  await snap(page, 'after-wait')

  // pairing check: each damage event followed within 2s by a flash mount
  if (dmgEvents.length === 0) fail('no damage_taken events received within wait window — hostiles never hit us?')
  else {
    let paired = 0
    const used = new Set()
    for (const e of dmgEvents) {
      const idx = flashLog.findIndex((f, k) => !used.has(k) && f.time >= e.t - 500 && f.time <= e.t + 2500)
      if (idx >= 0) { used.add(idx); paired++ }
    }
    note(`pairing: ${paired}/${dmgEvents.length} damage events matched to a flash mount within ±2.5s`)
    if (paired !== dmgEvents.length) fail(`only ${paired}/${dmgEvents.length} events paired with a flash`)
    if (flashLog.length !== dmgEvents.length) note(`NOTE: counts differ (events=${dmgEvents.length}, mounts=${flashLog.length})`)
    const absorbedEvents = dmgEvents.filter((e) => /absorb/i.test(e.raw)).length
    const absorbedMounts = flashLog.filter((f) => f.className.includes('absorbed')).length
    note(`absorbed: events=${absorbedEvents}, mounts with .absorbed=${absorbedMounts}`)
  }

  // ---- 6. GET OUT ----
  let out = false
  for (let n = 0; n < 7 && !out; n++) {
    i = frames.length
    await send(page, 'disengage', 1800)
    i = frames.length
    await send(page, `@py print('MARK_LOOPCHK', me in (here.db.combat_loop or []), '|', me.db.in_combat)`)
    const chk = await waitFor(page, i, 'MARK_LOOPCHK', 6000)
    if (chk && /MARK_LOOPCHK\s*False/.test(clean(chk.text))) { out = true; note(`disengaged after ${n + 1} attempt(s)`) }
    else await page.waitForTimeout(1500)
  }
  if (!out) {
    note('force-clearing combat state')
    i = frames.length
    await send(page, `@py (here.db.combat_loop or []).clear() if here.db.combat_loop else None; me.db.in_combat = 0; me.db.combat_turn = 1; print('MARK_FORCE')`)
    await waitFor(page, i, 'MARK_FORCE', 6000)
  }
  await send(page, '@tel Mystvale Square', 1500)
  note('teleported to Mystvale Square')

  // ---- 7. Cleanup ----
  i = frames.length
  await send(page, `@py from evennia.utils.search import search_object; rooms=[r for n in ('The Mine — Low Passage','The Mine — Main Chamber') for r in search_object(n) if hasattr(r,'exits')]; [(r.db.combat_loop or []).clear() for r in rooms if r.db.combat_loop]; me.db.body = 3; me.db.total_body = 3; me.db.bleed_points = 3; me.db.death_points = 3; me.db.in_combat = 0; me.db.combat_turn = 1; print('MARK_CLEAN', [(r.key, list(r.db.combat_loop or [])) for r in rooms], '| hp', me.db.body, me.db.total_body, me.db.bleed_points, me.db.death_points)`)
  const cl = await waitFor(page, i, 'MARK_CLEAN', 8000)
  if (cl) note('CLEANUP confirmed: ' + clean(cl.text).slice(0, 250))
  else fail('CLEANUP: no echo — verify manually')

  await browser.close()

  log('\n========== VERDICT: ' + verdict + ' ==========')
  log('\n========== CONSOLE ERRORS ==========')
  if (!consoleErrors.length) log('(none)')
  else consoleErrors.slice(0, 40).forEach((e) => log('  ' + e))
  log('\n========== SCREENSHOTS ==========')
  shots.forEach((s) => log('  ' + s))
  process.exit(verdict === 'FAIL' ? 1 : 0)
}

main().catch((e) => { console.error('FATAL', e); process.exit(2) })
