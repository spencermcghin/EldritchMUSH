/**
 * telegraph-quest-2.mjs — follow-up: T2 giver hint, T3 locked journal steps,
 * T4 re-verify (Phoenix presence + prereq). Stepwise @py with tracebacks.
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
// Strip @py input-echo lines (">>> ..." / "&gt;&gt;&gt; ...") from a frame,
// whether the echo arrives as its own frame or bundled with output.
function stripEcho(f) {
  return f.split(/\n|<br\s*\/?>/i).filter(l => !/(&gt;|>){3}/.test(l)).join('\n')
}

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
  note(`[${mark}] NO ECHO. Recent frames: ` + clean(lastFrames(6)).slice(0, 600))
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
    const card = page.locator('.charsel-screen .charsel-card', { hasText: CHAR }).first()
    await card.click()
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

  const ctxData = {}

  // ---- T2 stepwise ----
  await T('T2-giver-hint', async ({ note, fail, partial }) => {
    // step 1: available quests
    let r = await pyStep(page, note, 'MARK_S1',
      `from commands.quests import _available_quests; me.ndb.t2av = _available_quests(me); print('MARK_S1 ok ' + str(len(me.ndb.t2av)))`)
    note('S1 available quests: ' + (r || 'none').slice(0, 500))
    if (!r) { fail('_available_quests failed (see frames above)'); return }

    // step 2: filter ordered-beat quests with givers.
    // NOTE: @py exec scoping — only the comprehension's FIRST iterable sees
    // same-line locals, so everything referenced in conditions is inlined
    // (me + builtins are visible; helpers like hasreq are not).
    r = await pyStep(page, note, 'MARK_S2',
      `me.ndb.t2c = [[q['key'], q['title'], q.get('giver',''), (list(q['outcomes'])[0] if q.get('outcomes') else '')] for q in (me.ndb.t2av or []) if q.get('giver') and any(o.get('requires') for od in (q.get('outcomes') or {'x': q}).values() for o in (od.get('objectives') or []))]; print('MARK_S2 ok ' + str(len(me.ndb.t2c)))`)
    note('S2 candidates: ' + (r || 'none').slice(0, 400))
    if (!r) { fail('candidate filter failed (see frames above)'); return }

    // step 3: pick (prefer rat_company_descent), dump json
    r = await pyStep(page, note, 'MARK_S3',
      `import json; c = [x for x in me.ndb.t2c if x[0] == 'rat_company_descent'] or me.ndb.t2c; print('MARK_S3 ' + json.dumps(c[:3]))`)
    const m = r && r.match(/MARK_S3 (\[.*\])/)
    if (!m) { fail('could not parse candidates: ' + (r || '').slice(0, 300)); return }
    const cands = JSON.parse(m[1])
    if (!cands.length) { fail('no ordered-beat quests available'); return }
    const [qkey, qtitle, giver, outcome] = cands[0]
    ctxData.quest = { qkey, qtitle, giver, outcome }
    note(`candidate: ${qkey} "${qtitle}" giver="${giver}" outcome="${outcome}"`)

    // step 4: locate giver + clear hint ndb
    r = await pyStep(page, note, 'MARK_S4',
      `from evennia.utils.search import search_object; ns = [o for o in search_object(${JSON.stringify(giver)}) if o.db.is_npc and o.location]; n = ns[0] if ns else None; n and setattr(n.ndb, 'quest_hinted', set()); print('MARK_S4 ' + (n.location.dbref if n else 'NONE') + ' | ' + (n.location.key if n else 'NOROOM'))`)
    const gm = r && r.match(/MARK_S4\s+(#\d+)\s*\|\s*(.+)/)
    if (!gm) { fail('giver not located: ' + (r || '').slice(0, 200)); return }
    const giverRoom = gm[1]
    ctxData.quest.giverRoom = giverRoom
    note(`giver room: ${giverRoom} (${gm[2].trim()}); hint ndb cleared`)

    // approach
    await send(page, '@tel The Tavern', 1500)
    let i = frames.length
    await send(page, `@tel ${giverRoom}`, 1000)
    const hint = await waitFor(page, i, /has a task for you/i, 8000)
    await page.waitForTimeout(500)
    await snap(page, 't2-hint')
    if (!hint) { fail('no giver hint on arrival: ' + clean(lastFrames(6)).slice(0, 400)); return }
    note(`HINT: "${clean(hint.text).slice(0, 350)}"`)
    if (!/quest accept/i.test(hint.text)) partial('hint missing "quest accept" instruction')

    // re-entry: no repeat
    await send(page, '@tel The Tavern', 1500)
    i = frames.length
    await send(page, `@tel ${giverRoom}`, 1000)
    const rehint = await waitFor(page, i, /has a task for you/i, 7000)
    if (rehint) fail('hint REPEATED on re-entry: "' + clean(rehint.text).slice(0, 200) + '"')
    else note('no repeat hint on re-entry: OK')
  })

  // ---- T3 ----
  await T('T3-journal-locked-steps', async ({ note, fail, partial }) => {
    const q = ctxData.quest
    if (!q) { fail('no candidate quest — skipped'); return }
    let i = frames.length
    await send(page, `quest accept ${q.qtitle}`, 1200)
    if (q.outcome) {
      const prompt = findSince(i, /choose a path|requires you to choose/i)
      note(prompt ? 'path prompt: "' + clean(prompt.text).slice(0, 200) + '"' : 'no path prompt observed')
      await send(page, `quest accept ${q.qtitle} / ${q.outcome}`, 1500)
    }
    let r = await pyStep(page, note, 'MARK_ACC',
      `print('MARK_ACC ' + str(${JSON.stringify(q.qkey)} in (me.db.quests or {})) + ' | ' + str(((me.db.quests or {}).get(${JSON.stringify(q.qkey)}) or {}).get('status')))`)
    if (!r || !/MARK_ACC\s*True/.test(r)) { fail('quest not accepted: ' + (r || '').slice(0, 200)); return }
    note('accepted: ' + r.slice(0, 120))

    await send(page, 'quest', 1200)
    const modal = await page.locator('.qj-modal').first().waitFor({ state: 'visible', timeout: 8000 }).then(() => true).catch(() => false)
    if (!modal) fail('journal modal did not open on `quest`')
    else {
      await page.waitForTimeout(1200)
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
      const card = cards.find(c => c.title.toLowerCase().includes(q.qtitle.toLowerCase().slice(0, 12))) || cards[0]
      if (!card) fail('no quest card in journal')
      else {
        note(`card "${card.title}":`)
        card.objs.forEach(o => note(`  ${o.locked ? 'LOCKED' : 'open  '} tick='${o.tick}' count='${o.count}' opacity=${o.opacity} :: ${o.desc.slice(0, 60)}`))
        const locked = card.objs.filter(o => o.locked)
        if (!locked.length) fail('NO locked steps rendered')
        else {
          const bad = locked.filter(o => o.tick !== '🔒' || o.count !== 'later' || parseFloat(o.opacity) > 0.6)
          if (bad.length) fail('locked steps misrendered: ' + JSON.stringify(bad))
          else note(`${locked.length} locked steps all show 🔒 + "later" + dimmed: OK`)
        }
      }
      await page.keyboard.press('Escape')
      await page.waitForTimeout(600)
    }

    r = await pyStep(page, note, 'MARK_PAY',
      `from world.quest_journal_oob import _objectives_payload; import json; st = (me.db.quests or {}).get(${JSON.stringify(q.qkey)}); print('MARK_PAY ' + (json.dumps([[o['desc'][:28], o['locked']] for o in _objectives_payload(st['objectives'])]) if st else 'NOT ACCEPTED'))`)
    note('payload locked flags: ' + (r || 'none').replace(/.*MARK_PAY/, '').slice(0, 600))

    // cleanup: abandon
    await send(page, `quest abandon ${q.qtitle}`, 1200)
    r = await pyStep(page, note, 'MARK_GONE', `print('MARK_GONE ' + str(list((me.db.quests or {}).keys())))`)
    if (r && r.includes(q.qkey)) {
      note('abandon left state — force-removing')
      r = await pyStep(page, note, 'MARK_GONE2',
        `d = dict(me.db.quests or {}); d.pop(${JSON.stringify(q.qkey)}, None); me.db.quests = d; print('MARK_GONE2 ' + str(list((me.db.quests or {}).keys())))`)
    }
    if (r && !r.includes(q.qkey)) note('CLEANUP confirmed — quest removed: ' + r.replace(/.*MARK_GONE2?/, '').slice(0, 200))
    else fail('CLEANUP failed: ' + (r || 'no echo').slice(0, 200))
  })

  // ---- T4 re-verify ----
  await T('T4-reverify', async ({ note, fail, partial }) => {
    await send(page, '@tel The Broken Oar', 1800)
    const r = await pyStep(page, note, 'MARK_T4',
      `import json; from commands.quests import _prerequisites_met; from world.quest_data import QUESTS; npcs = [o.key for o in me.location.contents if o.db.is_npc]; done = 'caravan_attack' in [k for k, v in (me.db.quests or {}).items() if v.get('status') == 'completed']; sw = _prerequisites_met(me, QUESTS['the_sea_witch']); print('MARK_T4 ' + json.dumps({'room': me.location.key, 'npcs': npcs, 'caravan_done': done, 'sea_witch_prereqs_met': bool(sw)}))`)
    const m = r && r.match(/MARK_T4 (\{.*\})/)
    if (!m) { fail('no T4 echo: ' + (r || '').slice(0, 300)); return }
    const d = JSON.parse(m[1])
    note('state: ' + JSON.stringify(d))
    const phoenix = d.npcs.some(n => /phoenix/i.test(n))
    if (!phoenix) partial('Captain Phoenix Swallowsong NOT in The Broken Oar — available-here check is vacuous for her quest')
    if (!d.caravan_done && d.sea_witch_prereqs_met) fail('prereqs_met True despite caravan_attack incomplete')
    else if (!d.caravan_done) note('sea_witch prereqs_met=False with caravan_attack incomplete: filter correct')
  })

  // ---- re-verify T1 mine cleanup (run 1's verify echo was lost) ----
  await T('T1-cleanup-verify', async ({ note, fail }) => {
    const r = await pyStep(page, note, 'MARK_MINE',
      `from evennia.utils.search import search_object; rooms = [r for r in search_object('The Mine — Low Passage') if hasattr(r, 'exits')] + [r for r in search_object('The Mine — Main Chamber') if hasattr(r, 'exits')]; [(r.db.combat_loop or []).clear() for r in rooms if r.db.combat_loop]; me.db.in_combat = 0; me.db.combat_turn = 1; print('MARK_MINE ' + str([[r.key, len(r.db.combat_loop or [])] for r in rooms]) + ' | body=' + str(me.db.body) + ' bleed=' + str(me.db.bleed_points) + ' death=' + str(me.db.death_points))`)
    if (!r) fail('mine cleanup verify produced no echo')
    else note('mine rooms combat loops + Spencer HP: ' + r.replace(/.*MARK_MINE/, '').slice(0, 250))
  })

  // ---- park ----
  await T('FINAL', async ({ note }) => {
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
