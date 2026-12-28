/**
 * telegraph-quest.mjs — UAT live verify of combat telegraphs + quest-hook UX.
 * T1 telegraph/delayed-engage/flee, T2 giver hint, T3 locked journal steps,
 * T4 available-here prereq filter.
 *
 * Run: node telegraph-quest.mjs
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

const frames = []          // {t, text} decoded WS payloads in order
const rawFrames = []       // {t, raw} every frame raw (for OOB quest_log)
const consoleErrors = []
const results = []
const shots = []

function log(s) { console.log(s) }
function lastFrames(n = 12) { return frames.slice(-n).map(f => f.text).join('\n') }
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
  const p = path.join(SHOT_DIR, `uat-telq-${name}.png`)
  await page.screenshot({ path: p })
  shots.push(p)
  log(`  [SHOT] ${p}`)
  return p
}

function clean(s) {
  return (s || '').replace(/<[^>]+>/g, ' ').replace(/\|\[?[0-9a-zA-Z\/]{1,3}/g, '').replace(/\s+/g, ' ').trim()
}

// teleport with em-dash fallback via dbref
async function telRoom(page, roomName, verifyRe) {
  let i = frames.length
  await send(page, `@tel ${roomName}`, 1500)
  let ok = findSince(i, verifyRe)
  if (ok) return true
  ok = await waitFor(page, i, verifyRe, 4000)
  if (ok) return true
  i = frames.length
  await send(page, `@py from evennia.utils.search import search_object; rs=[r for r in search_object(${JSON.stringify(roomName)}) if hasattr(r,'exits')]; print('MARK_DBREF', rs[0].dbref if rs else 'NONE')`)
  const h = await waitFor(page, i, /MARK_DBREF/)
  const m = h && h.text.match(/MARK_DBREF\s+(#\d+)/)
  if (!m) return false
  i = frames.length
  await send(page, `@tel ${m[1]}`, 1500)
  return !!(await waitFor(page, i, verifyRe, 5000))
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

  const ctxData = {}  // shared between tests

  // ---- SETUP ----
  await T('SETUP', async ({ note, fail }) => {
    let i = frames.length
    await send(page, `@py import json; print('MARK_SETUP ' + json.dumps({'key': me.key, 'body': me.db.body, 'bleed': me.db.bleed_points, 'death': me.db.death_points, 'quest_keys': list((me.db.quests or {}).keys()), 'has_rcd': 'rat_company_descent' in (me.db.quests or {}), 'caravan_done': ((me.db.quests or {}).get('caravan_attack') or {}).get('status') == 'completed'}))`)
    const hit = await waitFor(page, i, 'MARK_SETUP')
    if (!hit) { fail('no setup echo: ' + clean(lastFrames(4))); return }
    const m = clean(hit.text).match(/MARK_SETUP (\{.*\})/)
    if (!m) { fail('could not parse setup json: ' + clean(hit.text)); return }
    ctxData.setup = JSON.parse(m[1])
    note('setup: ' + JSON.stringify(ctxData.setup))
  })

  // ---- T1 combat telegraph + delayed engage ----
  await T('T1-telegraph-engage', async ({ note, fail, partial }) => {
    const okLow = await telRoom(page, 'The Mine — Low Passage', /Low Passage/i)
    if (!okLow) { fail('could not reach Low Passage: ' + clean(lastFrames(5)).slice(0, 300)); return }
    note('arrived: The Mine — Low Passage (safe)')
    // pre-clear main chamber state so warning window is fresh
    let i = frames.length
    await send(page, `@py from evennia.utils.search import search_object; rs=[r for r in search_object('The Mine — Main Chamber') if hasattr(r,'exits')]; r=rs[0]; r.ndb.threat_warned_until=0; (r.db.combat_loop or []).clear() if r.db.combat_loop else None; [setattr(o.ndb,'engage_pending',False) for o in r.contents if o.db.is_npc]; print('MARK_T1_PRECLEAR', r.dbref, len([o for o in r.contents if o.db.is_aggressive]))`)
    const pre = await waitFor(page, i, 'MARK_T1_PRECLEAR')
    if (!pre) { fail('preclear failed: ' + clean(lastFrames(4))); return }
    note('main chamber precleared: ' + clean(pre.text).slice(-60))

    // walk in
    i = frames.length
    const tMove = Date.now()
    await send(page, 'deeper', 400)
    const warn = await waitFor(page, i, /breath to act/i, 8000)
    await page.waitForTimeout(600)
    await snap(page, 't1-telegraph')
    if (!warn) { fail('NO warning line after entering Main Chamber: ' + clean(lastFrames(6)).slice(0, 400)) }
    else {
      note(`WARNING (+${((warn.t - tMove) / 1000).toFixed(1)}s after move): "${clean(warn.text).slice(0, 300)}"`)
      // count warnings in everything received since the move (frames may bundle lines)
      const blob = frames.slice(i).filter(f => !isEcho(f.text)).map(f => f.text).join('\n')
      const nBreath = (blob.match(/breath to act/gi) || []).length
      const nMulti = (blob.match(/hostiles turn toward you as one/gi) || []).length
      const nSingle = (blob.match(/marks you — weapon out|marks you &mdash; weapon out|marks you .{0,8}weapon out/gi) || []).length
      note(`warning counts: 'breath to act'=${nBreath}, multi-hostile form=${nMulti}, single form=${nSingle}`)
      if (nBreath !== 1) fail(`expected exactly ONE warning, saw ${nBreath}`)
      else note('exactly ONE warning: OK')
    }

    // wait without acting for the delayed engage (8-12s scheduled)
    const tWarn = warn ? warn.t : Date.now()
    i = frames.length
    const engage = await waitFor(page, i, /added to the combat loop|strikes|attacks|swings|disarm|stagger|lunges/i, 20000)
    await page.waitForTimeout(800)
    await snap(page, 't1-engage')
    if (!engage) fail('no attack within 20s of warning: ' + clean(lastFrames(6)).slice(0, 400))
    else {
      note(`ENGAGE (+${((engage.t - tWarn) / 1000).toFixed(1)}s after warning): "${clean(engage.text).slice(0, 300)}"`)
      const more = frames.slice(engage.i + 1, engage.i + 6).map(f => clean(f.text)).filter(Boolean).join(' | ')
      note('following lines: ' + more.slice(0, 400))
    }

    // disengage until out
    let out = false
    for (let n = 0; n < 7 && !out; n++) {
      i = frames.length
      await send(page, 'disengage', 1800)
      const broke = findSince(i, /breaks away from combat/i)
      i = frames.length
      await send(page, `@py print('MARK_T1_LOOPCHK', me in (here.db.combat_loop or []), '|', me.db.in_combat)`)
      const chk = await waitFor(page, i, 'MARK_T1_LOOPCHK', 6000)
      if (chk && /MARK_T1_LOOPCHK\s*False/.test(clean(chk.text))) { out = true; note(`disengaged after ${n + 1} attempt(s)` + (broke ? ' (saw "breaks away from combat")' : '')) }
      else await page.waitForTimeout(1500)
    }
    if (!out) {
      partial('could not confirm disengage via loop check — force-clearing')
      await send(page, `@py (here.db.combat_loop or []).clear() if here.db.combat_loop else None; me.db.in_combat = 0; me.db.combat_turn = 1; print('MARK_T1_FORCE')`)
      await waitFor(page, frames.length - 1, 'MARK_T1_FORCE', 6000)
    }
    i = frames.length
    await send(page, 'up', 1200)
    const back = await waitFor(page, i, /Low Passage/i, 6000)
    if (back) note('moved up to Low Passage: OK')
    else { fail('could not move up: ' + clean(lastFrames(5)).slice(0, 300)); await telRoom(page, 'The Mine — Low Passage', /Low Passage/i) }

    // ---- FLEE TEST ----
    note('--- flee test ---')
    i = frames.length
    await send(page, `@py from evennia.utils.search import search_object; rs=[r for r in search_object('The Mine — Main Chamber') if hasattr(r,'exits')]; r=rs[0]; r.ndb.threat_warned_until=0; (r.db.combat_loop or []).clear() if r.db.combat_loop else None; [setattr(o.ndb,'engage_pending',False) for o in r.contents if o.db.is_npc]; print('MARK_T1_PRECLEAR2')`)
    await waitFor(page, i, 'MARK_T1_PRECLEAR2')
    i = frames.length
    const tMove2 = Date.now()
    await send(page, 'deeper', 300)
    const warn2 = await waitFor(page, i, /breath to act/i, 6000)
    if (!warn2) { fail('flee test: no warning on re-entry: ' + clean(lastFrames(5)).slice(0, 300)) }
    else note(`flee test warning (+${((warn2.t - tMove2) / 1000).toFixed(1)}s): "${clean(warn2.text).slice(0, 200)}"`)
    // flee immediately (well inside the 8s minimum engage delay)
    const iFled = frames.length
    await send(page, 'up', 800)
    const fled = await waitFor(page, iFled, /Low Passage/i, 5000)
    const tFlee = Date.now()
    note(`fled 'up' ${warn2 ? ((tFlee - warn2.t) / 1000).toFixed(1) : '?'}s after warning; back in Low Passage: ${!!fled}`)
    if (!fled) { fail('could not flee back up!'); return }
    // wait 16s; nothing should reach us
    const iWait = frames.length
    await page.waitForTimeout(16000)
    const stray = findSince(iWait, /added to the combat loop|strikes|attacks you|swings|marks you|hostiles turn toward|breath to act|lunges/i)
    i = frames.length
    await send(page, `@py print('MARK_T1_FLEECHK', me.db.in_combat, '|', me in (here.db.combat_loop or []))`)
    const fchk = await waitFor(page, i, 'MARK_T1_FLEECHK', 6000)
    note('post-flee state: ' + clean(fchk ? fchk.text : 'no echo').slice(0, 120))
    if (stray) fail('message/attack reached us after fleeing: "' + clean(stray.text).slice(0, 250) + '"')
    else note('15s+ in Low Passage: NO attack, NO combat — flee window honored: OK')

    // CLEANUP
    i = frames.length
    await send(page, `@py from evennia.utils.search import search_object; rooms=[r for n in ('The Mine — Low Passage','The Mine — Main Chamber') for r in search_object(n) if hasattr(r,'exits')]; [(r.db.combat_loop or []).clear() for r in rooms if r.db.combat_loop]; me.db.in_combat = 0; me.db.combat_turn = 1; print('MARK_T1_CLEAN', [(r.key, list(r.db.combat_loop or [])) for r in rooms])`)
    const cl = await waitFor(page, i, 'MARK_T1_CLEAN', 8000)
    note(cl ? 'CLEANUP combat loops cleared: ' + clean(cl.text).slice(0, 200) : 'CLEANUP: NO ECHO — verify manually')
    // restore body if damaged
    i = frames.length
    const s = ctxData.setup || {}
    if (s.key) {
      await send(page, `@py dmg = (me.db.body, me.db.bleed_points, me.db.death_points); me.db.body = ${s.body}; me.db.bleed_points = ${s.bleed}; me.db.death_points = ${s.death}; print('MARK_T1_HP was', dmg, 'restored')`)
      const hp = await waitFor(page, i, 'MARK_T1_HP', 6000)
      note('HP restore: ' + clean(hp ? hp.text : 'no echo').slice(0, 150))
    }
    await send(page, '@tel Mystvale Square', 1500)
    note('teleported to Mystvale Square')
  })

  // ---- T2 giver hint on approach ----
  await T('T2-giver-hint', async ({ note, fail, partial }) => {
    // find candidate: available quest with ordered beats (reuse for T3), prefer rat_company_descent
    let i = frames.length
    await send(page, `@py from commands.quests import _available_quests; import json; hasreq=lambda q: any(o.get('requires') for od in (q.get('outcomes') or {'_': q}).values() for o in (od.get('objectives') or [])); av=_available_quests(me); cands=[[q['key'], q['title'], q.get('giver',''), (list(q['outcomes'])[0] if q.get('outcomes') else '')] for q in av if q.get('giver') and hasreq(q)]; pref=[c for c in cands if c[0]=='rat_company_descent']; print('MARK_T2_CAND ' + json.dumps((pref or cands)[:5]))`)
    const ch = await waitFor(page, i, 'MARK_T2_CAND', 8000)
    const cm = ch && clean(ch.text).match(/MARK_T2_CAND (\[.*\])/)
    if (!cm) { fail('no candidates parsed: ' + clean(lastFrames(4)).slice(0, 300)); return }
    const cands = JSON.parse(cm[1])
    if (!cands.length) { fail('no available ordered-beat quests with givers — cannot run T2/T3'); return }
    const [qkey, qtitle, giver, outcome] = cands[0]
    ctxData.quest = { qkey, qtitle, giver, outcome }
    note(`candidate quest: ${qkey} "${qtitle}" giver="${giver}" outcome="${outcome}"`)

    // locate giver, clear hint ndb, get room dbref
    i = frames.length
    await send(page, `@py from evennia.utils.search import search_object; ns=[o for o in search_object(${JSON.stringify(giver)}) if o.db.is_npc and o.location]; n=ns[0] if ns else None; (setattr(n.ndb,'quest_hinted',set()) if n else None); print('MARK_T2_GIVER', n.location.dbref if n else 'NONE', '|', n.location.key if n else '')`)
    const gv = await waitFor(page, i, 'MARK_T2_GIVER', 8000)
    const gm = gv && clean(gv.text).match(/MARK_T2_GIVER\s+(#\d+)\s*\|\s*(.+)/)
    if (!gm) { fail('giver NPC not located: ' + clean(gv ? gv.text : lastFrames(3)).slice(0, 200)); return }
    const [, giverRoom, giverRoomName] = gm
    ctxData.quest.giverRoom = giverRoom
    note(`giver room: ${giverRoom} (${giverRoomName.trim()}); hint ndb cleared`)

    // approach from a neutral room
    await send(page, '@tel The Tavern', 1500)
    i = frames.length
    await send(page, `@tel ${giverRoom}`, 1000)
    const hint = await waitFor(page, i, /has a task for you/i, 8000)
    await page.waitForTimeout(500)
    await snap(page, 't2-hint')
    if (!hint) { fail('no giver hint on arrival: ' + clean(lastFrames(6)).slice(0, 400)); return }
    note(`HINT: "${clean(hint.text).slice(0, 300)}"`)
    if (!new RegExp(qtitle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i').test(hint.text)) partial(`hint does not mention expected title "${qtitle}"`)
    if (!/quest accept/i.test(hint.text)) partial('hint missing "quest accept <title>" instruction')

    // leave + re-enter: no repeat
    await send(page, '@tel The Tavern', 1500)
    i = frames.length
    await send(page, `@tel ${giverRoom}`, 1000)
    const rehint = await waitFor(page, i, /has a task for you/i, 7000)
    if (rehint) fail('hint REPEATED on re-entry: "' + clean(rehint.text).slice(0, 200) + '"')
    else note('no repeat hint on re-entry: OK (once per visit)')
  })

  // ---- T3 locked steps in journal ----
  await T('T3-journal-locked-steps', async ({ note, fail, partial }) => {
    const q = ctxData.quest
    if (!q) { fail('no candidate quest from T2 — skipping'); return }
    // we are in the giver room already (end of T2)
    let i = frames.length
    await send(page, `quest accept ${q.qtitle}`, 1200)
    if (q.outcome) {
      const prompt = await waitFor(page, i, /choose a path|requires you to choose/i, 6000)
      note(prompt ? 'path prompt shown: "' + clean(prompt.text).slice(0, 200) + '"' : 'no path prompt seen (frames: ' + clean(lastFrames(3)).slice(0, 200) + ')')
      i = frames.length
      await send(page, `quest accept ${q.qtitle} / ${q.outcome}`, 1500)
    }
    // verify accepted
    i = frames.length
    await send(page, `@py print('MARK_T3_ACC', ${JSON.stringify(q.qkey)} in (me.db.quests or {}), '|', ((me.db.quests or {}).get(${JSON.stringify(q.qkey)}) or {}).get('status'))`)
    const acc = await waitFor(page, i, 'MARK_T3_ACC', 8000)
    if (!acc || !/MARK_T3_ACC\s*True/.test(clean(acc.text))) { fail('quest not accepted: ' + clean(acc ? acc.text : lastFrames(4)).slice(0, 300)); return }
    note('quest accepted: ' + clean(acc.text).slice(0, 120))

    // open the journal modal
    await send(page, 'quest', 1200)
    const modal = await page.locator('.qj-modal').first().waitFor({ state: 'visible', timeout: 8000 }).then(() => true).catch(() => false)
    if (!modal) { fail('quest journal modal did not open on `quest`'); }
    else {
      await page.waitForTimeout(1200) // let __quest_ui__ data land
      const cards = await page.evaluate(() => {
        return [...document.querySelectorAll('.qj-card')].map(c => ({
          title: c.querySelector('.qj-card-title')?.innerText || '',
          objs: [...c.querySelectorAll('.qj-obj')].map(o => ({
            locked: o.classList.contains('locked'),
            opacity: getComputedStyle(o).opacity,
            tick: o.querySelector('.qj-obj-tick')?.innerText || '',
            desc: o.querySelector('.qj-obj-desc')?.innerText || '',
            count: o.querySelector('.qj-obj-count')?.innerText || '',
          })),
        }))
      })
      await snap(page, 't3-journal-locked')
      const card = cards.find(c => c.title.toLowerCase().includes(q.qtitle.toLowerCase().slice(0, 12))) || cards[0]
      if (!card) fail('no quest card rendered in journal')
      else {
        note(`card "${card.title}" objs: ` + JSON.stringify(card.objs))
        const locked = card.objs.filter(o => o.locked)
        const unlocked = card.objs.filter(o => !o.locked)
        if (!locked.length) fail('NO locked steps rendered (expected gated steps dimmed)')
        else {
          note(`${locked.length} locked / ${unlocked.length} unlocked steps`)
          const bad = locked.filter(o => o.tick !== '🔒' || o.count !== 'later' || parseFloat(o.opacity) > 0.6)
          if (bad.length) fail('locked steps wrong rendering: ' + JSON.stringify(bad))
          else note('all locked steps show 🔒 + "later" + dimmed (opacity ' + locked[0].opacity + '): OK')
        }
      }
      await page.keyboard.press('Escape')
      await page.waitForTimeout(600)
    }

    // payload check
    i = frames.length
    await send(page, `@py from world.quest_journal_oob import _objectives_payload; import json; st=(me.db.quests or {}).get(${JSON.stringify(q.qkey)}); print('MARK_T3_PAY ' + (json.dumps([(o['desc'][:30], o['locked']) for o in _objectives_payload(st['objectives'])]) if st else 'NOT ACCEPTED'))`)
    const pay = await waitFor(page, i, 'MARK_T3_PAY', 8000)
    if (!pay) fail('no payload echo')
    else note('payload locked flags: ' + clean(pay.text).replace(/.*MARK_T3_PAY/, '').slice(0, 600))

    // CLEANUP: abandon
    i = frames.length
    await send(page, `quest abandon ${q.qtitle}`, 1200)
    i = frames.length
    await send(page, `@py print('MARK_T3_GONE', list((me.db.quests or {}).keys()))`)
    let gone = await waitFor(page, i, 'MARK_T3_GONE', 8000)
    if (gone && gone.text.includes(q.qkey)) {
      note('abandon left state behind — force-removing')
      i = frames.length
      await send(page, `@py d=dict(me.db.quests or {}); d.pop(${JSON.stringify(q.qkey)}, None); me.db.quests = d; print('MARK_T3_GONE2', list((me.db.quests or {}).keys()))`)
      gone = await waitFor(page, i, 'MARK_T3_GONE2', 8000)
    }
    if (gone && !gone.text.includes(q.qkey)) note('CLEANUP confirmed — quest removed. keys now: ' + clean(gone.text).replace(/.*MARK_T3_GONE2?/, '').slice(0, 300))
    else fail('CLEANUP: quest state still present: ' + clean(gone ? gone.text : 'no echo').slice(0, 200))
  })

  // ---- T4 available-here prereq filter ----
  await T('T4-available-prereq-filter', async ({ note, fail, partial }) => {
    const ok = await telRoom(page, 'The Broken Oar', /Broken Oar/i)
    if (!ok) { fail('could not reach The Broken Oar'); return }
    let i = frames.length
    await send(page, `@py print('MARK_T4_PRE', 'caravan_attack' in [k for k,v in (me.db.quests or {}).items() if v.get('status')=='completed'], '|', [o.key for o in me.location.contents if o.db.is_npc])`)
    const pre = await waitFor(page, i, 'MARK_T4_PRE', 8000)
    if (!pre) { fail('no prereq echo'); return }
    const preClean = clean(pre.text)
    note('caravan_attack completed? + NPCs here: ' + preClean.replace(/.*MARK_T4_PRE/, '').slice(0, 300))
    const caravanDone = /MARK_T4_PRE\s*True/.test(preClean)
    if (caravanDone) { partial('caravan_attack already completed — Sea Witch SHOULD be listed; flipping assertion'); }
    if (!/phoenix/i.test(preClean)) partial('Captain Phoenix not in room — filter result may be vacuous')

    // trigger the real OOB path
    const rawIdx = rawFrames.length
    await send(page, '__quest_ui__', 1500)
    await page.waitForTimeout(1500)
    let payload = null
    for (let k = rawFrames.length - 1; k >= rawIdx; k--) {
      if (rawFrames[k].raw.includes('quest_log')) {
        try {
          const j = JSON.parse(rawFrames[k].raw)
          payload = Array.isArray(j) ? (j[2] && Object.keys(j[2]).length ? j[2] : j[1] && j[1][0]) : j
        } catch {}
        break
      }
    }
    if (!payload) {
      note('no quest_log OOB frame captured — falling back to server-side recompute')
      i = frames.length
      await send(page, `@py from commands.quests import _prerequisites_met, _available_quests; from world.quest_data import QUESTS; import json; npcs={(o.key or '').lower() for o in me.location.contents if o.db.is_npc}; here=[[k, q['title'], _prerequisites_met(me, q)] for k,q in QUESTS.items() if (q.get('giver') or '').lower() in npcs and k not in (me.db.quests or {}) and not q.get('parent')]; print('MARK_T4_HERE ' + json.dumps(here))`)
      const h = await waitFor(page, i, 'MARK_T4_HERE', 8000)
      const hm = h && clean(h.text).match(/MARK_T4_HERE (\[.*\])/)
      if (!hm) { fail('fallback recompute failed: ' + clean(lastFrames(4)).slice(0, 300)); return }
      const rows = JSON.parse(hm[1])
      note('givers-here quests (key, title, prereqs_met): ' + JSON.stringify(rows))
      const sw = rows.find(r => r[0] === 'the_sea_witch')
      if (!sw) note('the_sea_witch not offered by any NPC here / already on it')
      else if (!caravanDone && sw[2] === false) note('the_sea_witch prereqs_met=False → filtered from Available-here: OK')
      else if (!caravanDone && sw[2] === true) fail('the_sea_witch prereqs_met=True despite caravan_attack incomplete')
      return
    }
    const avail = (payload.availableHere || payload.available_here || [])
    note('availableHere via OOB: ' + JSON.stringify(avail.map(a => a.title || a.key)))
    const listed = avail.some(a => (a.key === 'the_sea_witch') || /sea witch/i.test(a.title || ''))
    if (!caravanDone && listed) fail('The Sea Witch IS listed despite caravan_attack incomplete')
    else if (!caravanDone) note('The Sea Witch correctly NOT in availableHere: OK')
    else if (caravanDone && listed) note('caravan_attack done and Sea Witch listed: consistent')
    else partial('caravan_attack done but Sea Witch NOT listed — check other gating (maybe already accepted)')
    await snap(page, 't4-broken-oar')
  })

  // ---- FINAL cleanup ----
  await T('FINAL-cleanup', async ({ note, fail }) => {
    let i = frames.length
    await send(page, `@py from evennia.utils.search import search_object; rooms=[r for n in ('The Mine — Low Passage','The Mine — Main Chamber') for r in search_object(n) if hasattr(r,'exits')]; [(r.db.combat_loop or []).clear() for r in rooms if r.db.combat_loop]; me.db.in_combat = 0; me.db.combat_turn = 1; print('MARK_FIN_LOOPS', [(r.key, list(r.db.combat_loop or [])) for r in rooms], '| me.in_combat=', me.db.in_combat)`)
    const c1 = await waitFor(page, i, 'MARK_FIN_LOOPS', 8000)
    note(c1 ? 'mine combat loops re-verified empty: ' + clean(c1.text).slice(0, 250) : 'WARN: no echo on loop verify')
    i = frames.length
    const q = ctxData.quest
    if (q) {
      await send(page, `@py print('MARK_FIN_Q', ${JSON.stringify(q.qkey)} in (me.db.quests or {}))`)
      const c2 = await waitFor(page, i, 'MARK_FIN_Q', 8000)
      if (c2 && /MARK_FIN_Q\s*False/.test(clean(c2.text))) note('quest state confirmed removed')
      else fail('quest state still present at final check')
    }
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
