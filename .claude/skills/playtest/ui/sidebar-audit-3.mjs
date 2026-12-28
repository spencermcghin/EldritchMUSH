/**
 * sidebar-audit-3.mjs — final pass: push-builder probes at forge/merchant,
 * typed equip flow, combat context, stale-state diagnosis, cleanup.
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
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&#x27;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
    .replace(/\|\[?[0-9a-zA-Z\/]{1,3}/g, '').replace(/\s+/g, ' ').trim()
}
function isEcho(f) { return /^(\s|<[^>]+>)*(&gt;|>){3}/.test(f) || f.includes('&gt;&gt;&gt;') }
function framesSince(idx) { return frames.slice(idx).filter(f => !isEcho(f.text)).map(f => clean(f.text)).filter(Boolean) }
const FLUSH_SHIM = "import sys as _ss; _ss.stdout.flush = (lambda *a: None); _ss.stderr.flush = (lambda *a: None); "
async function snap(page, name) { await fs.mkdir(SHOT_DIR, { recursive: true }); const p = path.join(SHOT_DIR, `sb3-${name}.png`); await page.screenshot({ path: p }); return p }
async function typeCmd(page, cmd, settle = 900) {
  if (cmd.startsWith('@py ')) cmd = '@py ' + FLUSH_SHIM + cmd.slice(4)
  const input = page.locator('.cmd-input').first()
  await input.click()
  await input.fill(cmd)
  await input.press('Enter')
  await page.waitForTimeout(settle)
}
async function waitText(page, sinceIdx, re, timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    for (let i = sinceIdx; i < frames.length; i++) {
      if (isEcho(frames[i].text)) continue
      if (re.test(clean(frames[i].text))) return frames[i]
    }
    await page.waitForTimeout(200)
  }
  return null
}
async function listSidebar(page) {
  return page.evaluate(() => {
    const out = []
    document.querySelectorAll('.cmd-sidebar .cmd-category').forEach(cat => {
      const catName = cat.querySelector('.cmd-category-header')?.textContent?.trim() || '?'
      cat.querySelectorAll('.cmd-entry').forEach(e => out.push({
        label: e.querySelector('.cmd-key')?.textContent?.trim() || '',
        category: catName,
      }))
    })
    return out
  })
}
async function closeAllModals(page) {
  for (let n = 0; n < 3; n++) {
    for (const sel of ['[class*="modal-close"]', '.command-prompt-close']) {
      const c = page.locator(sel); const cnt = await c.count()
      for (let k = 0; k < cnt; k++) { try { await c.nth(k).click({ timeout: 600 }) } catch {} }
    }
    await page.keyboard.press('Escape').catch(() => {})
    await page.waitForTimeout(250)
    if (!(await page.locator('[class*="backdrop"], [class*="overlay"]').count())) return
  }
}
async function clickSidebarButton(page, label) {
  await closeAllModals(page)
  const btn = page.locator('.cmd-sidebar .cmd-entry', { hasText: label }).first()
  if (!(await btn.count())) return false
  await btn.click({ timeout: 8000 })
  await page.waitForTimeout(600)
  return true
}
function record(context, button, sent, result, evidence) {
  findings.push({ context, button, sent, result, evidence: (evidence || '').slice(0, 450) })
  log(`  [${context}] ${button} -> ${result} :: ${(evidence || '').slice(0, 220)}`)
}
async function pyMark(page, mark, code, timeout = 15000) {
  const i = frames.length
  await typeCmd(page, `@py ${code}`, 1200)
  const h = await waitText(page, i, new RegExp(mark), timeout)
  if (!h) return null
  await page.waitForTimeout(400)
  const idx = frames.indexOf(h)
  return frames.slice(idx).filter(f => !isEcho(f.text)).map(f => clean(f.text)).filter(Boolean).join(' ')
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
  await page.goto(URL, { waitUntil: 'domcontentloaded' })
  const winner = await Promise.race([
    page.locator('.cmd-sidebar').first().waitFor({ state: 'visible', timeout: 25000 }).then(() => 'game').catch(() => null),
    page.locator('.charsel-screen').first().waitFor({ state: 'visible', timeout: 25000 }).then(() => 'charsel').catch(() => null),
  ])
  if (!winner) { log('FATAL login'); process.exit(2) }
  if (winner === 'charsel') {
    await page.waitForTimeout(800)
    await page.locator('.charsel-screen .charsel-card', { hasText: CHAR }).first().click()
    await page.waitForSelector('.cmd-sidebar', { timeout: 15000 })
  }
  await page.waitForTimeout(1500)

  // ── 0: stale combat state diagnosis + scrub; also leftover weapon cleanup ──
  const stale = await pyMark(page, 'MARK_STALE',
    `loops=[]; import evennia; [loops.append((r.key, [c.key for c in (r.db.combat_loop or [])])) for r in evennia.search_object('', typeclass='typeclasses.rooms.Room') if r.db.combat_loop and me in r.db.combat_loop]; print('MARK_STALE turn=' + repr(me.db.combat_turn) + ' loops=' + repr(loops))`, 20000)
  record('probe', 'stale combat state', '@py', stale ? 'INFO' : 'FAILED', stale || '')
  const scrub0 = await pyMark(page, 'MARK_SCRUB0',
    `import evennia; rs=[r for r in evennia.ObjectDB.objects.all() if hasattr(r,'exits') and (r.db.combat_loop or None) and me in r.db.combat_loop]; [r.db.combat_loop.remove(me) for r in rs]; me.db.combat_turn=0; junk=[o for o in me.contents if 'iron medium' in o.key.lower()]; [o.delete() for o in junk]; me.db.right_slot=[]; me.db.left_slot=[]; me.db.weapon_level=0; print('MARK_SCRUB0 rooms=' + str(len(rs)) + ' junk=' + str(len(junk)))`, 25000)
  record('cleanup', 'scrub stale loops + leftover weapons', '@py', scrub0 ? 'DONE' : 'CHECK', scrub0 || '')

  // re-test heal now that combat state is clean (from a room without 'heal' exit)
  await typeCmd(page, '@tel #2058', 1800)
  let i = frames.length
  await typeCmd(page, 'heal Spencer', 1500)
  record('probe', 'heal Spencer (clean state, Apotheca)', 'heal Spencer', 'INFO', framesSince(i).join(' | '))

  // ── 1: forge — does the builder include crafting? does manual push update sidebar? ──
  const bs = await pyMark(page, 'MARK_BS1', `me.db._audit_bs = me.db.blacksmith or 0; me.db.blacksmith = me.db.blacksmith or 1; print('MARK_BS1 set')`)
  await typeCmd(page, '@tel #2053', 2000)
  await page.waitForTimeout(1200)
  const built = await pyMark(page, 'MARK_BUILD',
    `from world.available_commands import build_available_commands as b; print('MARK_BUILD ' + repr([c['key'] for c in b(me)]))`)
  record('forge', 'build_available_commands() at Crafter\'s Quarter', '@py', built ? 'INFO' : 'FAILED', built || '')
  await pyMark(page, 'MARK_PUSH1', `from world.available_commands import push_available_commands as p; p(me); print('MARK_PUSH1 ok')`)
  await page.waitForTimeout(1200)
  let inv = await listSidebar(page)
  log('forge sidebar after manual push: ' + inv.map(b => b.label).join(', '))
  await snap(page, 'forge-after-push')
  record('forge', 'sidebar after manual push', '', inv.some(b => b.label === 'Crafting') ? 'CRAFTING-SHOWN' : 'CRAFTING-MISSING', inv.map(b => b.label).join(', '))
  if (inv.some(b => b.label === 'Crafting')) {
    i = frames.length
    await clickSidebarButton(page, 'Crafting')
    const opened = await page.locator('[class*="crafting"]').first().waitFor({ state: 'visible', timeout: 5000 }).then(() => true).catch(() => false)
    await snap(page, 'crafting-modal')
    record('forge', 'Crafting button click', '__crafting_ui__', opened ? 'MODAL-OPENED' : 'NO-MODAL', framesSince(i).slice(0, 2).join(' | '))
    await closeAllModals(page)
  }
  if (inv.some(b => b.label === 'Repair')) {
    i = frames.length
    await clickSidebarButton(page, 'Repair')
    const modal = await page.locator('.command-prompt-modal').count()
    if (modal) {
      await page.locator('.command-prompt-input').fill('bogus-test-item')
      await page.keyboard.press('Enter')
      await page.waitForTimeout(1200)
    }
    record('forge', 'Repair button click', 'repair bogus-test-item', /is not available|Huh\?/i.test(framesSince(i).join(' ')) ? 'BROKEN' : 'OK', framesSince(i).join(' | '))
  }
  // test walking in via exit (does movement trigger push?) — walk out and back
  i = frames.length
  await typeCmd(page, 'square', 2000)   // exit back to Mystvale Square if exists
  await typeCmd(page, 'crafters', 2000) // exit from square to crafter's quarter
  await page.waitForTimeout(1500)
  inv = await listSidebar(page)
  record('forge', 'sidebar after walking in via exit', 'crafters', inv.some(b => b.label === 'Crafting') ? 'CRAFTING-SHOWN' : 'CRAFTING-MISSING', inv.map(b => b.label).join(', '))
  await pyMark(page, 'MARK_BSR1', `me.db.blacksmith = me.db._audit_bs; del me.db._audit_bs; print('MARK_BSR1 restored')`)

  // ── 2: merchant — same probes at Gateway (#2045) ──
  await typeCmd(page, '@tel #2045', 2000)
  await page.waitForTimeout(1000)
  const built2 = await pyMark(page, 'MARK_BUILD2',
    `from world.available_commands import build_available_commands as b; print('MARK_BUILD2 ' + repr([c['key'] for c in b(me)]))`)
  record('shop', 'build_available_commands() at Gateway', '@py', built2 ? 'INFO' : 'FAILED', built2 || '')
  await pyMark(page, 'MARK_PUSH2', `from world.available_commands import push_available_commands as p; p(me); print('MARK_PUSH2 ok')`)
  await page.waitForTimeout(1200)
  inv = await listSidebar(page)
  log('merchant sidebar after manual push: ' + inv.map(b => b.label).join(', '))
  await snap(page, 'merchant-after-push')
  record('shop', 'sidebar after manual push', '', inv.some(b => b.label === 'Browse') ? 'SHOP-BTNS-SHOWN' : 'SHOP-BTNS-MISSING', inv.map(b => b.label).join(', '))
  if (inv.some(b => b.label === 'Shop / Trade')) {
    i = frames.length
    await clickSidebarButton(page, 'Shop / Trade')
    const opened = await page.locator('[class*="shop-modal"]').first().waitFor({ state: 'visible', timeout: 5000 }).then(() => true).catch(() => false)
    await snap(page, 'shop-modal')
    record('shop', 'Shop / Trade click', '__shop_ui__', opened ? 'MODAL-OPENED' : 'NO-MODAL', framesSince(i).slice(0, 2).join(' | '))
    await closeAllModals(page)
  }
  if (inv.some(b => b.label === 'Browse')) {
    i = frames.length
    await clickSidebarButton(page, 'Browse')
    await page.waitForTimeout(300)
    const promptOpen = await page.locator('.command-prompt-modal').count()
    if (promptOpen) { await page.keyboard.press('Escape') }
    const injected = await page.locator('.cmd-input').inputValue().catch(() => '')
    await page.waitForTimeout(800)
    record('shop', 'Browse click', `prompt=${!!promptOpen} injected="${injected}"`,
      framesSince(i).some(t => /Wares/i.test(t)) ? 'OK-SENT' : (injected ? 'INJECT-ONLY' : (promptOpen ? 'PROMPT' : 'NO-EFFECT')),
      framesSince(i).join(' | ').slice(0, 250))
    await page.locator('.cmd-input').fill('')
  }

  // ── 3: typed equip flow (multi-word, skill-locked item) ──
  await typeCmd(page, '@tel #2050', 2000)
  const spawnOut = await pyMark(page, 'MARK_SPAWN',
    `from evennia.prototypes.spawner import spawn; w=spawn('IRON_MEDIUM_WEAPON')[0]; w.move_to(me, quiet=True); print('MARK_SPAWN ' + w.dbref + ' :: ' + w.key)`)
  const spm = spawnOut && spawnOut.match(/MARK_SPAWN (#\d+) :: ([A-Za-z ]+)/)
  if (spm) {
    const wref = spm[1], wname = spm[2].trim()
    log(`spawned '${wname}' ${wref}`)
    // modal: confirm the equip button is disabled w/ skill tag (already seen), screenshot it
    await clickSidebarButton(page, 'Equip / Unequip')
    await page.waitForTimeout(1600)
    const card = page.locator('.equip-item-card', { hasText: new RegExp(wname, 'i') }).first()
    if (await card.count()) {
      const disabled = await card.locator('.equip-action-btn.equip[disabled]').count()
      const skillTag = clean(await card.locator('.equip-item-skill-tag').textContent().catch(() => '') || '')
      await snap(page, 'equip-card')
      record('equip', 'modal card state', '', disabled ? 'EQUIP-BTN-DISABLED' : 'EQUIP-BTN-ENABLED', `disabled=${disabled} skillTag="${skillTag}"`)
    } else record('equip', 'modal card', '', 'NOT-FOUND', '')
    await closeAllModals(page)
    // typed equip (multi-word name) — inputfuncs path
    i = frames.length
    await typeCmd(page, `equip ${wname.toLowerCase()}`, 1500)
    record('equip', `typed:equip ${wname.toLowerCase()}`, `equip ${wname.toLowerCase()}`, framesSince(i).length ? 'RESPONDED' : 'NO-FEEDBACK', framesSince(i).join(' | '))
    const slot1 = await pyMark(page, 'MARK_SLOT1', `print('MARK_SLOT1 ' + repr(me.db.right_slot) + ' // ' + repr(me.db.left_slot))`)
    record('equip', 'slots after typed equip', '@py', /iron/i.test(slot1 || '') ? 'EQUIPPED-OK' : 'NOT-EQUIPPED', slot1 || '')
    i = frames.length
    await typeCmd(page, `unequip ${wname.toLowerCase()}`, 1500)
    record('equip', `typed:unequip`, `unequip ${wname.toLowerCase()}`, framesSince(i).length ? 'RESPONDED' : 'NO-FEEDBACK', framesSince(i).join(' | '))
    const slot2 = await pyMark(page, 'MARK_SLOT2', `print('MARK_SLOT2 ' + repr(me.db.right_slot) + ' // ' + repr(me.db.left_slot))`)
    record('equip', 'slots after typed unequip', '@py', /iron/i.test(slot2 || '') ? 'STILL-EQUIPPED' : 'UNEQUIPPED-OK', slot2 || '')
    const del = await pyMark(page, 'MARK_WDEL', `ws=[o for o in me.contents if o.dbref=='${wref}']; [w.delete() for w in ws]; me.db.right_slot=[]; me.db.left_slot=[]; me.db.weapon_level=0; print('MARK_WDEL ' + str(len(ws)))`)
    record('cleanup', 'delete spawned weapon', '@py', /MARK_WDEL 1/.test(del || '') ? 'DONE' : 'CHECK', del || '')
  } else record('equip', 'spawn', '', 'FAILED', spawnOut || '')

  // ── 4: combat context ──
  const chamber = await pyMark(page, 'MARK_CHAMBER',
    `import evennia; rs=[r for r in evennia.ObjectDB.objects.filter(db_key__icontains='Main Chamber') if hasattr(r,'exits')]; r=rs[0] if rs else None; ns=[(o.key, bool(o.db.is_aggressive), o.db.bleed_points) for o in (r.contents if r else []) if o.db.is_npc]; print('MARK_CHAMBER ' + (r.dbref if r else '#0') + ' ' + repr(ns))`, 20000)
  log('chamber probe: ' + chamber)
  const cm = chamber && chamber.match(/MARK_CHAMBER (#\d+) \[\('([^']+)'/)
  if (cm) {
    await typeCmd(page, `@tel ${cm[1]}`, 2000)
    await page.waitForTimeout(1200)
    const target = cm[2]
    i = frames.length
    await typeCmd(page, `strike ${target}`, 2000)
    await page.waitForTimeout(1500)
    const banner = await page.locator('.combat-banner').count()
    inv = await listSidebar(page)
    log('combat sidebar: ' + inv.map(b => `${b.category}/${b.label}`).join(', '))
    await snap(page, 'combat-sidebar')
    record('combat', 'enter combat: banner + buttons', `strike ${target}`, banner ? 'COMBAT-UI-OK' : 'NO-BANNER',
      'combat buttons: ' + inv.filter(b => b.category === 'Combat').map(b => b.label).join(', ') + ' || ' + framesSince(i).slice(0, 3).join(' | '))
    if (inv.some(b => b.label === 'Cleave')) {
      i = frames.length
      await clickSidebarButton(page, 'Cleave')
      await page.waitForTimeout(900)
      const promptOpen = await page.locator('.command-prompt-modal').count()
      if (promptOpen) await page.keyboard.press('Escape')
      record('combat', 'Cleave click', 'cleave (bare)', /Usage/i.test(framesSince(i).join(' ')) ? 'DEGRADED-USAGE-ERROR' : (promptOpen ? 'PROMPT' : 'CHECK'), framesSince(i).join(' | '))
    }
    if (inv.some(b => b.label === 'Skip Turn')) {
      i = frames.length
      await clickSidebarButton(page, 'Skip Turn')
      await page.waitForTimeout(1400)
      record('combat', 'Skip Turn click', 'skip', framesSince(i).length ? 'RESPONDED' : 'NO-FEEDBACK', framesSince(i).join(' | '))
    }
    i = frames.length
    await clickSidebarButton(page, 'Disengage')
    await page.waitForTimeout(2000)
    record('combat', 'Disengage click', 'disengage', framesSince(i).length ? 'RESPONDED' : 'NO-FEEDBACK', framesSince(i).join(' | '))
    await typeCmd(page, '@tel #2050', 2000)
    const scrub = await pyMark(page, 'MARK_SCRUB',
      `import evennia; r=evennia.search_object('${cm[1]}')[0]; loop=r.db.combat_loop or []; (loop.remove(me) if me in loop else None); me.db.combat_turn=0; me.db.body=me.db.total_body; me.db.bleed_points=3; me.db.death_points=3; print('MARK_SCRUB ' + repr([c.key for c in loop]))`)
    record('cleanup', 'combat scrub + heal', '@py', scrub ? 'DONE' : 'CHECK', scrub || '')
  } else record('combat', '(context)', '', 'SKIPPED', chamber || '')

  // ── final ──
  const fin = await pyMark(page, 'MARK_FIN', `junk=[o for o in me.contents if 'iron medium' in o.key.lower()]; [o.delete() for o in junk]; print('MARK_FIN loc=' + me.location.key + ' junk=' + str(len(junk)) + ' turn=' + repr(me.db.combat_turn) + ' body=' + repr(me.db.body))`)
  record('cleanup', 'final park + verify', '@py', fin ? 'DONE' : 'CHECK', fin || '')
  await snap(page, 'final')

  log('\n========== FINDINGS ==========')
  for (const f of findings) log(`[${f.context}] ${f.button} | ${f.result}\n    ${f.evidence}`)
  log('\n========== CONSOLE ERRORS ==========')
  if (!consoleErrors.length) log('(none)')
  else consoleErrors.slice(0, 40).forEach(e => log(e))
  await browser.close()
}
main().catch(e => { console.error('FATAL', e); process.exit(1) })
