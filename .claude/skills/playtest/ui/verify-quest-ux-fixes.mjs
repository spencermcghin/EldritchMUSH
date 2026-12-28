/**
 * verify-quest-ux-fixes.mjs — focused re-verify of 3 deployed quest-UX fixes on UAT.
 * V1 `quest` auto-opens modal (no text wall)
 * V2 Available Here tab + one-click Accept + locked steps + no |w junk
 * V3 `rep` auto-opens reputation modal
 *
 * Run: node verify-quest-ux-fixes.mjs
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

async function send(page, cmd, settle = 800) {
  if (cmd.startsWith('@py ')) cmd = '@py ' + FLUSH_SHIM + cmd.slice(4)
  const input = page.locator('.cmd-input').first()
  await input.click()
  await input.fill(cmd)
  await input.press('Enter')
  await page.waitForTimeout(settle)
}

async function snap(page, name) {
  await fs.mkdir(SHOT_DIR, { recursive: true })
  const p = path.join(SHOT_DIR, `uat-qfix-${name}.png`)
  await page.screenshot({ path: p })
  shots.push(p)
  log(`  [SHOT] ${p}`)
  return p
}

function clean(s) {
  return (s || '').replace(/<[^>]+>/g, ' ').replace(/\|\[?[0-9a-zA-Z\/]{1,3}/g, '').replace(/\s+/g, ' ').trim()
}

async function closeModalIfOpen(page) {
  await page.keyboard.press('Escape')
  await page.waitForTimeout(500)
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
    const card = page.locator('.charsel-screen .charsel-card', { hasText: CHAR }).first()
    if (!(await card.count())) { log(`FATAL: no character card '${CHAR}'`); await browser.close(); process.exit(2) }
    await card.click()
    await page.waitForSelector('.cmd-sidebar', { timeout: 15000 })
  }
  await page.waitForTimeout(1200)
  await snap(page, '00-logged-in')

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

  // Move to Mystvale Square up front (also needed for V2)
  await send(page, '@tel Mystvale Square', 1800)

  // ---- V1: `quest` auto-opens the modal ----
  await T('V1-quest-opens-modal', async ({ note, fail, partial }) => {
    const i = frames.length
    await send(page, 'quest', 600)
    const opened = await page.locator('.qj-modal').first().waitFor({ state: 'visible', timeout: 8000 }).then(() => true).catch(() => false)
    await page.waitForTimeout(800)
    await snap(page, 'v1-quest-modal')
    if (!opened) { fail('`quest` did NOT open the Quest Journal modal. last frames: ' + clean(lastFrames(5)).slice(0, 300)); return }
    note('Quest Journal modal opened on `quest`: OK')
    // text-wall check: any chat frame since the command containing box art / QUEST JOURNAL banner
    const wall = findSince(i, /╔|═══|QUEST JOURNAL ══/)
    if (wall) fail('text wall ALSO printed to chat: "' + clean(wall.text).slice(0, 200) + '"')
    else note('no "╔══ QUEST JOURNAL ══╗" text wall in chat: OK')
    // also check rendered chat output area just in case frames missed it
    const chatHasWall = await page.evaluate(() => {
      const el = document.querySelector('.cmd-output, .messages, .chat-log, main')
      return el ? /╔|QUEST JOURNAL ══/.test(el.innerText) : false
    })
    if (chatHasWall) fail('rendered chat pane contains QUEST JOURNAL box art')
    else note('rendered chat pane clean of journal box art: OK')
    await closeModalIfOpen(page)
  })

  // ---- V2: Available Here tab + one-click accept ----
  await T('V2-available-here-accept', async ({ note, fail, partial }) => {
    // confirm location + Captain Dunn present
    let i = frames.length
    await send(page, `@py print('MARK_V2_LOC', here.key, '|', [o.key for o in here.contents if o.db.is_npc], '|', list((me.db.quests or {}).keys()))`)
    const loc = await waitFor(page, i, 'MARK_V2_LOC', 8000)
    note('location/NPCs/quests: ' + clean(loc ? loc.text : 'no echo').replace(/.*MARK_V2_LOC/, '').slice(0, 300))

    await send(page, 'quest', 600)
    const opened = await page.locator('.qj-modal').first().waitFor({ state: 'visible', timeout: 8000 }).then(() => true).catch(() => false)
    if (!opened) { fail('modal did not open'); return }
    await page.waitForTimeout(1500) // let __quest_ui__ payload land

    // click Available Here tab
    const tabBtn = page.locator('.qj-tab', { hasText: 'Available Here' }).first()
    if (!(await tabBtn.count())) { fail('no "Available Here" tab found'); return }
    await tabBtn.click()
    await page.waitForTimeout(800)
    await snap(page, 'v2-available-tab')

    const cards = await page.evaluate(() => {
      return [...document.querySelectorAll('.qj-available-card')].map(c => ({
        title: c.querySelector('.qj-card-title')?.innerText?.trim() || '',
        outcome: c.querySelector('.qj-card-outcome')?.innerText?.trim() || '',
        giver: c.querySelector('.qj-card-giver')?.innerText?.trim() || '',
        desc: c.querySelector('.qj-card-desc')?.innerText?.trim() || '',
        nObjs: c.querySelectorAll('.qj-obj').length,
        rewards: c.querySelector('.qj-reward-text')?.innerText?.trim() || '',
        hasAccept: !!c.querySelector('.qj-accept-btn'),
      }))
    })
    note('available cards: ' + JSON.stringify(cards))
    const mine = cards.filter(c => /they call it a mine/i.test(c.title))
    if (mine.length !== 2) { fail(`expected 2 "They Call It a Mine" rows, got ${mine.length}`) }
    else {
      note('two "They Call It a Mine" rows: OK')
      if (mine[0].outcome && mine[1].outcome && mine[0].outcome !== mine[1].outcome) note(`distinct path labels: "${mine[0].outcome}" vs "${mine[1].outcome}": OK`)
      else fail(`path labels missing or identical: "${mine[0].outcome}" / "${mine[1].outcome}"`)
      for (const [j, m] of mine.entries()) {
        if (!m.giver) fail(`row ${j} missing giver`)
        if (!m.desc) fail(`row ${j} missing description`)
        if (!m.nObjs) fail(`row ${j} missing step list`)
        if (!m.rewards) fail(`row ${j} missing rewards`)
        if (!m.hasAccept) fail(`row ${j} missing Accept button`)
      }
      if (mine.every(m => m.giver && m.desc && m.nObjs && m.rewards && m.hasAccept)) note('both rows have giver/desc/steps/rewards/Accept: OK')
      if (mine[0].desc === mine[1].desc) partial('row descriptions are identical (outcome descriptions may not differ)')
    }

    // color-code junk check across whole modal
    const modalText = await page.evaluate(() => document.querySelector('.qj-modal')?.innerText || '')
    const junk = modalText.match(/\|[rRgGyYbBwWmMcCnx05][a-z]?/g)
    if (junk) fail('color-code junk in modal text: ' + JSON.stringify([...new Set(junk)]))
    else note('no |w-style color-code junk in modal: OK')

    // one-click Accept on the FIRST mine row
    const acceptBtn = page.locator('.qj-available-card', { hasText: 'They Call It a Mine' }).first().locator('.qj-accept-btn')
    if (!(await acceptBtn.count())) { fail('no Accept button to click'); return }
    i = frames.length
    await acceptBtn.click()
    await page.waitForTimeout(2500) // accept + auto refresh + tab switch

    const activeTabSelected = await page.evaluate(() => {
      const t = [...document.querySelectorAll('.qj-tab')].find(b => b.innerText.includes('Active'))
      return t ? t.classList.contains('active') : false
    })
    note('switched to Active tab after Accept: ' + activeTabSelected)
    if (!activeTabSelected) partial('did not auto-switch to Active tab')

    const activeCards = await page.evaluate(() => {
      return [...document.querySelectorAll('.qj-card-active')].map(c => ({
        title: c.querySelector('.qj-card-title')?.innerText?.trim() || '',
        outcome: c.querySelector('.qj-card-outcome')?.innerText?.trim() || '',
        objs: [...c.querySelectorAll('.qj-obj')].map(o => ({
          locked: o.classList.contains('locked'),
          tick: o.querySelector('.qj-obj-tick')?.innerText || '',
          desc: (o.querySelector('.qj-obj-desc')?.innerText || '').slice(0, 60),
          count: o.querySelector('.qj-obj-count')?.innerText || '',
        })),
      }))
    })
    await snap(page, 'v2-active-locked')
    const card = activeCards.find(c => /they call it a mine/i.test(c.title))
    if (!card) { fail('accepted quest not shown on Active tab. cards: ' + JSON.stringify(activeCards.map(c => c.title))) }
    else {
      note(`active card "${card.title}" path "${card.outcome}" steps: ` + JSON.stringify(card.objs))
      const locked = card.objs.filter(o => o.locked)
      if (!card.objs.length) fail('no steps rendered on active card')
      else if (!locked.length) fail('NO locked later steps rendered (expected 🔒/"later" on gated steps)')
      else {
        const bad = locked.filter(o => o.tick !== '🔒' || o.count !== 'later')
        if (bad.length) fail('locked steps wrong rendering: ' + JSON.stringify(bad))
        else note(`${locked.length} locked step(s) show 🔒 + "later": OK`)
      }
    }
    // junk check again on active view
    const modalText2 = await page.evaluate(() => document.querySelector('.qj-modal')?.innerText || '')
    const junk2 = modalText2.match(/\|[rRgGyYbBwWmMcCnx05][a-z]?/g)
    if (junk2) fail('color-code junk on Active view: ' + JSON.stringify([...new Set(junk2)]))
    else note('no color-code junk on Active view: OK')

    await closeModalIfOpen(page)

    // CLEANUP — abandon via command
    i = frames.length
    await send(page, 'quest abandon They Call It a Mine', 1500)
    note('abandon echo: ' + clean(lastFrames(3)).slice(0, 200))
    i = frames.length
    await send(page, `@py print('MARK_V2_GONE', list((me.db.quests or {}).keys()))`)
    let gone = await waitFor(page, i, 'MARK_V2_GONE', 8000)
    if (gone && /rat_company_descent/.test(gone.text)) {
      note('abandon left state — force-removing')
      i = frames.length
      await send(page, `@py d=dict(me.db.quests or {}); d.pop('rat_company_descent', None); me.db.quests = d; print('MARK_V2_GONE2', list((me.db.quests or {}).keys()))`)
      gone = await waitFor(page, i, 'MARK_V2_GONE2', 8000)
    }
    if (gone && !/rat_company_descent/.test(gone.text)) note('CLEANUP confirmed — rat_company_descent gone. keys: ' + clean(gone.text).replace(/.*MARK_V2_GONE2?/, '').slice(0, 250))
    else fail('CLEANUP: quest state still present: ' + clean(gone ? gone.text : 'no echo').slice(0, 200))
  })

  // ---- V3: rep auto-opens reputation modal ----
  await T('V3-rep-opens-modal', async ({ note, fail, partial }) => {
    const i = frames.length
    await send(page, 'rep', 600)
    const opened = await page.locator('.rep-modal').first().waitFor({ state: 'visible', timeout: 8000 }).then(() => true).catch(() => false)
    await page.waitForTimeout(800)
    await snap(page, 'v3-rep-modal')
    if (!opened) {
      fail('`rep` did NOT open a reputation modal. chat output: ' + clean(lastFrames(6)).slice(0, 400))
    } else {
      note('Reputation modal opened on `rep`: OK')
      const body = await page.evaluate(() => (document.querySelector('.rep-modal')?.innerText || '').slice(0, 400))
      note('modal text head: "' + body.replace(/\s+/g, ' ').slice(0, 250) + '"')
      const junk = body.match(/\|[rRgGyYbBwWmMcCnx05][a-z]?/g)
      if (junk) fail('color-code junk in rep modal: ' + JSON.stringify([...new Set(junk)]))
      // did plain text also print?
      const txt = findSince(i, /reputation|standing/i)
      note(txt ? 'plain-text rep output ALSO in chat (informational): "' + clean(txt.text).slice(0, 150) + '"' : 'no plain-text rep wall in chat')
    }
    await closeModalIfOpen(page)
  })

  // ---- park ----
  await T('PARK', async ({ note }) => {
    const i = frames.length
    await send(page, '@tel Mystvale Square', 1800)
    await send(page, `@py print('MARK_PARK', here.key, '|', list((me.db.quests or {}).keys()))`)
    const p = await waitFor(page, i, 'MARK_PARK', 8000)
    note('parked: ' + clean(p ? p.text : 'no echo').replace(/.*MARK_PARK/, '').slice(0, 200))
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
