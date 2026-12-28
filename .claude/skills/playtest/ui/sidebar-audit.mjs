/**
 * sidebar-audit.mjs — Live audit of every left-sidebar command button on UAT.
 * Clicks each button in each reachable context, records server response.
 * Run: node sidebar-audit.mjs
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
const findings = []

function log(s) { console.log(s) }
function clean(s) {
  return (s || '').replace(/<[^>]+>/g, ' ')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
    .replace(/\|\[?[0-9a-zA-Z\/]{1,3}/g, '').replace(/\s+/g, ' ').trim()
}
function isEcho(f) { return /^(\s|<[^>]+>)*(&gt;|>){3}/.test(f) || f.includes('&gt;&gt;&gt;') }
function framesSince(idx) {
  return frames.slice(idx).filter(f => !isEcho(f.text)).map(f => clean(f.text)).filter(Boolean)
}

async function snap(page, name) {
  await fs.mkdir(SHOT_DIR, { recursive: true })
  const p = path.join(SHOT_DIR, `sb-audit-${name}.png`)
  await page.screenshot({ path: p })
  return p
}

const FLUSH_SHIM = "import sys as _ss; _ss.stdout.flush = (lambda *a: None); _ss.stderr.flush = (lambda *a: None); "

async function typeCmd(page, cmd, settle = 900) {
  if (cmd.startsWith('@py ')) cmd = '@py ' + FLUSH_SHIM + cmd.slice(4)
  const input = page.locator('.cmd-input').first()
  await input.click()
  await input.fill(cmd)
  await input.press('Enter')
  await page.waitForTimeout(settle)
}

async function waitText(page, sinceIdx, re, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    for (let i = sinceIdx; i < frames.length; i++) {
      if (isEcho(frames[i].text)) continue
      if (re.test(frames[i].text)) return frames[i]
    }
    await page.waitForTimeout(200)
  }
  return null
}

// List sidebar buttons currently visible: [{label, args, category}]
async function listSidebar(page) {
  return page.evaluate(() => {
    const out = []
    document.querySelectorAll('.cmd-sidebar .cmd-category').forEach(cat => {
      const catName = cat.querySelector('.cmd-category-header')?.textContent?.trim() || '?'
      cat.querySelectorAll('.cmd-entry').forEach(e => {
        out.push({
          label: e.querySelector('.cmd-key')?.textContent?.trim() || '',
          args: e.querySelector('.cmd-args')?.textContent?.trim() || '',
          category: catName,
        })
      })
    })
    return out
  })
}

async function closeAllModals(page) {
  for (let n = 0; n < 3; n++) {
    const sels = ['.equip-modal-close', '.shop-modal-close', '.crafting-modal-close', '.command-prompt-close',
      '[class*="modal-close"]', '[class*="-close"]']
    let closed = false
    for (const sel of sels) {
      const c = page.locator(sel)
      const cnt = await c.count()
      for (let k = 0; k < cnt; k++) {
        try { await c.nth(k).click({ timeout: 800 }); closed = true; await page.waitForTimeout(250) } catch {}
      }
    }
    await page.keyboard.press('Escape').catch(() => {})
    await page.waitForTimeout(250)
    const backdrops = await page.locator('[class*="backdrop"], [class*="overlay"]').count()
    if (!backdrops) return
    if (!closed) {
      try { await page.mouse.click(5, 5) } catch {}
      await page.waitForTimeout(250)
    }
  }
}

async function clickSidebarButton(page, label) {
  await closeAllModals(page)
  const btn = page.locator('.cmd-sidebar .cmd-entry', { hasText: label }).first()
  if (!(await btn.count())) return false
  await btn.click({ timeout: 8000 })
  await page.waitForTimeout(500)
  return true
}

// If a prompt modal opened, optionally fill + submit, else cancel.
async function handlePrompt(page, fillValue) {
  const modal = page.locator('.command-prompt-modal')
  if (!(await modal.count())) return 'no-modal'
  if (fillValue == null) {
    await page.keyboard.press('Escape')
    await page.waitForTimeout(300)
    return 'cancelled'
  }
  await page.locator('.command-prompt-input').fill(fillValue)
  await page.keyboard.press('Enter')
  await page.waitForTimeout(900)
  return 'submitted'
}

function record(context, button, sent, result, evidence) {
  findings.push({ context, button, sent, result, evidence: (evidence || '').slice(0, 350) })
  log(`  [${context}] ${button} -> ${result} :: ${(evidence || '').slice(0, 160)}`)
}

async function telRoom(page, roomName, verifyRe) {
  let i = frames.length
  await typeCmd(page, `@tel ${roomName}`, 1500)
  if (await waitText(page, i, verifyRe, 4000)) return true
  i = frames.length
  await typeCmd(page, `@py from evennia.utils.search import search_object; rs=[r for r in search_object(${JSON.stringify(roomName)}) if hasattr(r,'exits')]; print('MARK_DBREF', rs[0].dbref if rs else 'NONE')`)
  const h = await waitText(page, i, /MARK_DBREF/)
  const m = h && h.text.match(/MARK_DBREF\s+(#\d+)/)
  if (!m) return false
  i = frames.length
  await typeCmd(page, `@tel ${m[1]}`, 1500)
  return !!(await waitText(page, i, verifyRe, 5000))
}

// Test one click-button: click, handle prompt, report what came back.
async function testButton(page, context, label, { fill = undefined, expectModal = null } = {}) {
  const i = frames.length
  const clicked = await clickSidebarButton(page, label)
  if (!clicked) { record(context, label, '?', 'NOT-FOUND', 'button not visible'); return }
  // non-prompt modals (equip/shop/crafting)
  if (expectModal) {
    const m = page.locator(expectModal)
    const ok = await m.first().waitFor({ state: 'visible', timeout: 5000 }).then(() => true).catch(() => false)
    record(context, label, `(opens ${expectModal})`, ok ? 'MODAL-OPENED' : 'MODAL-FAILED', framesSince(i).join(' | '))
    if (ok) { await page.keyboard.press('Escape'); await page.waitForTimeout(400) }
    // also try close buttons
    for (const sel of ['.equip-modal-close', '.shop-modal-close', '.crafting-modal-close', '.command-prompt-close']) {
      const c = page.locator(sel)
      if (await c.count()) { await c.first().click().catch(() => {}); await page.waitForTimeout(300) }
    }
    return
  }
  const promptState = await handlePrompt(page, fill)
  await page.waitForTimeout(700)
  const resp = framesSince(i).join(' | ')
  await closeAllModals(page)
  let verdict = 'OK'
  if (/is not available|not a valid command|Huh\?|Command .* is not/i.test(resp)) verdict = 'BROKEN-NO-COMMAND'
  else if (promptState === 'cancelled') verdict = 'PROMPT-ONLY(cancelled)'
  else if (!resp) verdict = 'NO-FEEDBACK'
  record(context, label, promptState === 'submitted' ? `${label.toLowerCase()} ${fill}` : label.toLowerCase(), verdict, resp)
}

// Type a raw command (simulating exactly what a button would send) and report.
async function testTyped(page, context, cmd, note = '') {
  await closeAllModals(page)
  const i = frames.length
  await typeCmd(page, cmd, 1200)
  const resp = framesSince(i).join(' | ')
  let verdict = 'OK'
  if (/is not available|not a valid command|Huh\?/i.test(resp)) verdict = 'BROKEN-NO-COMMAND'
  else if (!resp) verdict = 'NO-FEEDBACK'
  record(context, `typed:${cmd}${note ? ' (' + note + ')' : ''}`, cmd, verdict, resp)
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

  log(`-> ${URL}`)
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
    if (!(await card.count())) { log(`FATAL: no character '${CHAR}'`); await browser.close(); process.exit(2) }
    await card.click()
    await page.waitForSelector('.cmd-sidebar', { timeout: 15000 })
  }
  await page.waitForTimeout(1500)

  // record original skill values so we can restore
  let i = frames.length
  await typeCmd(page, `@py import json; print('MARK_SKILLS ' + json.dumps({s: getattr(me.db, s, 0) for s in ['tracking','perception','blacksmith','alchemist','medicine','chirurgeon','resist','cleave','stabilize','battlefieldmedicine']}))`)
  const sk = await waitText(page, i, /MARK_SKILLS/)
  const skillsOrig = sk ? JSON.parse(clean(sk.text).match(/MARK_SKILLS (\{.*\})/)[1]) : null
  log('original skills: ' + JSON.stringify(skillsOrig))

  // ===== CONTEXT 1: normal town (Mystvale Square) =====
  await telRoom(page, 'Mystvale Square', /Mystvale Square/i)
  await page.waitForTimeout(1200)
  let inv = await listSidebar(page)
  log('\n=== TOWN sidebar buttons ===\n' + inv.map(b => `${b.category} / ${b.label} ${b.args}`).join('\n'))
  await snap(page, '01-town-sidebar')

  await testButton(page, 'town', 'Equip / Unequip', { expectModal: '.equip-modal' })
  await testButton(page, 'town', 'Look')
  await testButton(page, 'town', 'Say', { fill: 'Testing the sidebar audit.' })
  await testButton(page, 'town', 'Emote', { fill: 'glances over the command sidebar.' })
  await testButton(page, 'town', 'Who')
  await testButton(page, 'town', 'Help')
  // server-pushed general buttons (may or may not be present)
  for (const lbl of ['Inventory', 'Equipment', 'Character Sheet', 'Score']) {
    const present = inv.some(b => b.label === lbl)
    if (present) await testButton(page, 'town', lbl, lbl==='Inventory'?{expectModal:'.equip-modal'}:{})
    else record('town', lbl, lbl.toLowerCase(), 'NOT-SHOWN', 'not in sidebar in town context')
  }
  // Strike out of combat (server pushes it): submit a bogus target to see handling
  if (inv.some(b => b.label === 'Strike')) {
    await testButton(page, 'town', 'Strike', { fill: 'nobody-here' })
  }

  // ===== typed-command verification of suspect strings =====
  log('\n=== typed command checks (what buttons send) ===')
  await testTyped(page, 'typed', 'equipment', 'server-pushed Equipment button')
  await testTyped(page, 'typed', 'score', 'server-pushed Score button')
  await testTyped(page, 'typed', 'perception', 'server-pushed Perception button')
  await testTyped(page, 'typed', 'track', 'server-pushed Track button')
  await testTyped(page, 'typed', 'resist', 'server-pushed Resist button (combat)')
  await testTyped(page, 'typed', 'medicine Spencer', 'frontend Medicine button')
  await testTyped(page, 'typed', 'chirurgery Spencer', 'frontend+server Chirurgery button')
  await testTyped(page, 'typed', 'restore Spencer', 'control: actual chirurgery key')
  await testTyped(page, 'typed', 'heal Spencer', 'server-pushed Heal button')
  await testTyped(page, 'typed', 'cleave', 'frontend Cleave button sends bare cleave')
  await testTyped(page, 'typed', 'charsheet', 'Character Sheet button')

  // ===== Skill-button visibility: grant tracking/perception, re-push =====
  log('\n=== skill-gated buttons (tracking/perception granted) ===')
  await typeCmd(page, `@py me.db.tracking=1; me.db.perception=1; from world.available_commands import push_available_commands; push_available_commands(me); print('MARK_GRANT_OK')`)
  await page.waitForTimeout(1200)
  inv = await listSidebar(page)
  log('sidebar now: ' + inv.map(b => b.label).join(', '))
  await snap(page, '02-town-with-skills')
  for (const lbl of ['Track', 'Perception']) {
    if (inv.some(b => b.label === lbl)) await testButton(page, 'skill', lbl)
    else record('skill', lbl, lbl.toLowerCase(), 'NOT-SHOWN', 'expected after granting skill')
  }
  // restore
  await typeCmd(page, `@py me.db.tracking=${skillsOrig ? skillsOrig.tracking : 0}; me.db.perception=${skillsOrig ? skillsOrig.perception : 0}; from world.available_commands import push_available_commands; push_available_commands(me); print('MARK_RESTORE1')`)

  // ===== CONTEXT 2: forge / crafting =====
  log('\n=== forge context ===')
  i = frames.length
  await typeCmd(page, `@py from evennia.utils.search import search_object; from typeclasses.objects import Object; import evennia; objs=[o for o in evennia.ObjectDB.objects.all() if 'BlacksmithCmdSet' in [cs.key for cs in o.cmdset.all()]]; print('MARK_FORGE', objs[0].location.key if objs and objs[0].location else 'NONE', objs[0].location.dbref if objs and objs[0].location else '')`)
  const fh = await waitText(page, i, /MARK_FORGE/)
  const fm = fh && clean(fh.text).match(/MARK_FORGE (.+?) (#\d+)/)
  if (fm) {
    await typeCmd(page, `@py me.db.blacksmith = me.db.blacksmith or 1; print('MARK_BS_OK')`)
    i = frames.length
    await typeCmd(page, `@tel ${fm[2]}`, 2000)
    await page.waitForTimeout(1500)
    inv = await listSidebar(page)
    log(`forge room: ${fm[1]} — sidebar: ` + inv.map(b => b.label).join(', '))
    await snap(page, '03-forge-sidebar')
    if (inv.some(b => b.label === 'Crafting')) await testButton(page, 'forge', 'Crafting', { expectModal: '.crafting-modal, .crafting-modal-backdrop, [class*="crafting"]' })
    else record('forge', 'Crafting', '__crafting_ui__', 'NOT-SHOWN', 'no Crafting button at forge')
    if (inv.some(b => b.label === 'Repair')) await testButton(page, 'forge', 'Repair', { fill: null })
    else record('forge', 'Repair', 'repair', 'NOT-SHOWN', 'no Repair button at forge')
    await typeCmd(page, `@py me.db.blacksmith=${skillsOrig ? skillsOrig.blacksmith : 0}; print('MARK_BS_RESTORE')`)
  } else {
    record('forge', '(context)', '', 'SKIPPED', 'no forge object found')
  }

  // ===== CONTEXT 3: merchant / shop =====
  log('\n=== merchant context ===')
  i = frames.length
  await typeCmd(page, `@py import evennia; ms=[o for o in evennia.ObjectDB.objects.all() if o.db.shop_inventory is not None and o.location]; print('MARK_MERCH', ms[0].key if ms else 'NONE', ms[0].location.dbref if ms else '')`)
  const mh = await waitText(page, i, /MARK_MERCH/)
  const mm = mh && clean(mh.text).match(/MARK_MERCH (.+?) (#\d+)/)
  if (mm) {
    await typeCmd(page, `@tel ${mm[2]}`, 2000)
    await page.waitForTimeout(1500)
    inv = await listSidebar(page)
    log(`merchant room (merchant: ${mm[1]}) — sidebar: ` + inv.map(b => b.label).join(', '))
    await snap(page, '04-merchant-sidebar')
    if (inv.some(b => b.label === 'Shop / Trade')) await testButton(page, 'shop', 'Shop / Trade', { expectModal: '.shop-modal, .shop-modal-backdrop, [class*="shop-modal"]' })
    for (const lbl of ['Browse', 'Buy', 'Sell']) {
      if (inv.some(b => b.label === lbl)) {
        if (lbl === 'Browse') await testButton(page, 'shop', 'Browse')
        else await testButton(page, 'shop', lbl, { fill: null }) // open prompt, cancel (don't actually buy)
      } else record('shop', lbl, lbl.toLowerCase(), 'NOT-SHOWN', 'not in sidebar at merchant')
    }
  } else {
    record('shop', '(context)', '', 'SKIPPED', 'no merchant found')
  }

  // ===== EQUIP FLOW =====
  log('\n=== equip flow ===')
  await telRoom(page, 'Mystvale Square', /Mystvale Square/i)
  i = frames.length
  await typeCmd(page, `@py from evennia.prototypes.spawner import spawn; w=spawn('IRON_MEDIUM_WEAPON')[0]; w.move_to(me, quiet=True); print('MARK_SPAWN', w.dbref, w.key)`)
  const sp = await waitText(page, i, /MARK_SPAWN/)
  const spm = sp && clean(sp.text).match(/MARK_SPAWN (#\d+) (.+)/)
  if (spm) {
    const wref = spm[1], wname = spm[2].trim()
    log(`spawned ${wname} ${wref}`)
    // open equip modal, find the item, click its Equip button
    await clickSidebarButton(page, 'Equip / Unequip')
    await page.waitForTimeout(1500)
    const card = page.locator('.equip-item-card', { hasText: wname }).first()
    let viaModal = false
    if (await card.count()) {
      const btn = card.locator('.equip-action-btn.equip').first()
      if (await btn.count()) {
        i = frames.length
        await btn.click()
        await page.waitForTimeout(1500)
        record('equip', `modal Equip button (${wname})`, `equip ${wname} [to slot]`, 'CLICKED', framesSince(i).join(' | '))
        viaModal = true
      } else record('equip', 'modal Equip button', '', 'NOT-FOUND', 'card present but no equip button')
    } else record('equip', 'modal item card', '', 'NOT-FOUND', `no card for '${wname}' in equip modal`)
    await page.keyboard.press('Escape'); await page.waitForTimeout(400)
    const closeBtn = page.locator('.equip-modal-close')
    if (await closeBtn.count()) { await closeBtn.click().catch(() => {}); await page.waitForTimeout(300) }
    if (!viaModal) {
      await testTyped(page, 'equip', `equip ${wname}`)
    }
    // verify slot
    i = frames.length
    await typeCmd(page, `@py print('MARK_SLOT', repr(me.db.right_slot), '|', repr(me.db.left_slot))`)
    const sl = await waitText(page, i, /MARK_SLOT/)
    record('equip', 'right/left slot after equip', '@py', /iron/i.test(sl ? sl.text : '') ? 'EQUIPPED-OK' : 'SLOT-EMPTY', clean(sl ? sl.text : 'no response'))
    // typed unequip
    await testTyped(page, 'equip', `unequip ${wname}`)
    i = frames.length
    await typeCmd(page, `@py print('MARK_SLOT2', repr(me.db.right_slot), '|', repr(me.db.left_slot))`)
    const sl2 = await waitText(page, i, /MARK_SLOT2/)
    record('equip', 'slots after unequip', '@py', /iron/i.test(sl2 ? sl2.text : '') ? 'STILL-EQUIPPED' : 'UNEQUIPPED-OK', clean(sl2 ? sl2.text : 'no response'))
    // typed equip (multi-word name test)
    await testTyped(page, 'equip', `equip ${wname}`)
    await testTyped(page, 'equip', `unequip ${wname}`)
    // cleanup weapon
    await typeCmd(page, `@py import evennia; w=evennia.search_object('${wref}')[0]; w.delete(); print('MARK_WDEL')`)
    record('cleanup', 'delete spawned weapon', wref, 'DONE', '')
  } else {
    record('equip', 'spawn', '', 'FAILED', clean(frames.slice(i).map(f => f.text).join(' | ')).slice(0, 300))
  }

  // ===== CONTEXT 4: combat (mine) =====
  log('\n=== combat context ===')
  const okLow = await telRoom(page, 'The Mine — Low Passage', /Low Passage/i)
  if (okLow) {
    i = frames.length
    await typeCmd(page, 'deeper', 800)
    // wait for telegraph or hostiles
    await page.waitForTimeout(2500)
    // find a hostile name
    let j = frames.length
    await typeCmd(page, `@py hs=[o.key for o in me.location.contents if o.db.is_npc and (o.db.bleed_points or 0) > 0]; print('MARK_HOSTILES', hs)`)
    const hh = await waitText(page, j, /MARK_HOSTILES/)
    const hostiles = hh ? clean(hh.text) : ''
    log('hostiles: ' + hostiles)
    const hm = hostiles.match(/MARK_HOSTILES \[u?'([^']+)'/)
    if (hm) {
      const target = hm[1]
      j = frames.length
      await typeCmd(page, `strike ${target}`, 1500)
      await page.waitForTimeout(1500)
      const banner = await page.locator('.combat-banner').count()
      inv = await listSidebar(page)
      log('combat sidebar: ' + inv.map(b => `${b.category}/${b.label}`).join(', '))
      await snap(page, '05-combat-sidebar')
      record('combat', '(banner + buttons)', `strike ${target}`, banner ? 'COMBAT-UI-OK' : 'NO-BANNER',
        'buttons: ' + inv.filter(b => b.category === 'Combat').map(b => b.label).join(', ') + ' || ' + framesSince(j).slice(0, 4).join(' | '))
      // click Skip if my turn
      if (inv.some(b => b.label === 'Skip Turn')) {
        j = frames.length
        await clickSidebarButton(page, 'Skip Turn')
        await page.waitForTimeout(1200)
        record('combat', 'Skip Turn', 'skip', framesSince(j).length ? 'OK' : 'NO-FEEDBACK', framesSince(j).join(' | '))
      }
      // click Cleave (frontend sends bare cleave)
      if (inv.some(b => b.label === 'Cleave')) {
        j = frames.length
        await clickSidebarButton(page, 'Cleave')
        await page.waitForTimeout(300)
        await handlePrompt(page, null) // cancel if a prompt somehow opened
        await page.waitForTimeout(800)
        record('combat', 'Cleave (click)', 'cleave', /Usage/i.test(framesSince(j).join(' ')) ? 'DEGRADED-USAGE-ERROR' : 'OK', framesSince(j).join(' | '))
      }
      // disengage via button
      j = frames.length
      await clickSidebarButton(page, 'Disengage')
      await page.waitForTimeout(1500)
      record('combat', 'Disengage', 'disengage', framesSince(j).length ? 'OK' : 'NO-FEEDBACK', framesSince(j).join(' | '))
    } else {
      record('combat', '(context)', '', 'SKIPPED', 'no hostiles found in main chamber: ' + hostiles)
    }
    // get out fast + clear combat state
    await typeCmd(page, `@py r=me.location; (r.db.combat_loop or []).remove(me) if r.db.combat_loop and me in r.db.combat_loop else None; me.db.combat_turn=False; print('MARK_LOOPCLEAR')`, 800)
  } else {
    record('combat', '(context)', '', 'SKIPPED', 'could not reach Low Passage')
  }

  // ===== CLEANUP =====
  log('\n=== cleanup ===')
  await telRoom(page, 'Mystvale Square', /Mystvale Square/i)
  i = frames.length
  await typeCmd(page, `@py me.db.body=me.db.total_body; me.db.bleed_points=3; me.db.death_points=3; junk=[o for o in me.contents if 'iron medium' in o.key.lower()]; [o.delete() for o in junk]; print('MARK_CLEANUP', me.location.key, len(junk))`)
  const cl = await waitText(page, i, /MARK_CLEANUP/)
  record('cleanup', 'park + heal + sweep', '@py', cl ? 'DONE' : 'UNVERIFIED', clean(cl ? cl.text : ''))
  await snap(page, '99-final')

  // ===== REPORT =====
  log('\n\n========== FINDINGS ==========')
  for (const f of findings) log(`[${f.context}] ${f.button} | sent: ${f.sent} | ${f.result}\n    ${f.evidence}`)
  log('\n========== CONSOLE ERRORS ==========')
  if (!consoleErrors.length) log('(none)')
  else consoleErrors.slice(0, 40).forEach(e => log(e))

  await browser.close()
}

main().catch(e => { console.error('FATAL', e); process.exit(1) })
