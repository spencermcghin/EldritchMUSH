/**
 * sidebar-audit-2.mjs — follow-up: heal mystery, forge/merchant/combat contexts, equip flow.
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

async function snap(page, name) { await fs.mkdir(SHOT_DIR, { recursive: true }); const p = path.join(SHOT_DIR, `sb2-${name}.png`); await page.screenshot({ path: p }); return p }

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
        args: e.querySelector('.cmd-args')?.textContent?.trim() || '',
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
async function handlePrompt(page, fillValue) {
  const modal = page.locator('.command-prompt-modal')
  if (!(await modal.count())) return 'no-modal'
  if (fillValue == null) { await page.keyboard.press('Escape'); await page.waitForTimeout(300); return 'cancelled' }
  await page.locator('.command-prompt-input').fill(fillValue)
  await page.keyboard.press('Enter')
  await page.waitForTimeout(900)
  return 'submitted'
}
function record(context, button, sent, result, evidence) {
  findings.push({ context, button, sent, result, evidence: (evidence || '').slice(0, 400) })
  log(`  [${context}] ${button} -> ${result} :: ${(evidence || '').slice(0, 200)}`)
}
async function pyMark(page, mark, code, timeout = 15000) {
  const i = frames.length
  await typeCmd(page, `@py ${code}`, 1200)
  const h = await waitText(page, i, new RegExp(mark), timeout)
  if (!h) return null
  await page.waitForTimeout(400)
  // join the matched frame plus everything after it (server may split output)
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

  // ── A: heal mystery — is 'heal' in the merged cmdset? ──
  const healChk = await pyMark(page, 'MARK_HEALCHK',
    `ks=sorted({c.key for cs in me.cmdset.all() for c in cs.commands}); print('MARK_HEALCHK ' + repr([k for k in ks if k in ('heal','tend','treat','restore','medicine','strike','cleave','browse','buy','sell','quest')]))`)
  record('probe', 'cmdset heal keys', '@py', healChk ? 'INFO' : 'FAILED', healChk || '')
  const exitChk = await pyMark(page, 'MARK_EXITS',
    `import evennia; r=evennia.search_object('#2050')[0]; print('MARK_EXITS ' + repr([(e.key, list(e.aliases.all())) for e in r.exits]))`)
  record('probe', 'Mystvale Square exits', '@py', exitChk ? 'INFO' : 'FAILED', exitChk || '')
  // heal <target> from a room with no 'heal' exit
  await typeCmd(page, '@tel #2058', 1800)
  let ii = frames.length
  await typeCmd(page, 'heal Spencer', 1400)
  record('probe', 'heal Spencer from Apotheca (no heal exit?)', 'heal Spencer', 'INFO', framesSince(ii).join(' | '))
  ii = frames.length
  await typeCmd(page, 'medicine Spencer', 1400)
  record('probe', 'medicine Spencer from Apotheca', 'medicine Spencer', 'INFO', framesSince(ii).join(' | '))
  await typeCmd(page, '@tel #2050', 1800)
  // bare heal
  let i = frames.length
  await typeCmd(page, 'heal', 1200)
  record('probe', 'typed bare heal', 'heal', 'INFO', framesSince(i).join(' | '))
  i = frames.length
  await typeCmd(page, 'tend', 1200)
  record('probe', 'typed bare tend', 'tend', 'INFO', framesSince(i).join(' | '))

  // ── B: forge context ──
  const forge = await pyMark(page, 'MARK_FORGE',
    `import evennia; fs=[o for o in evennia.search_object('forge') if o.location]; loc=fs[0].location if fs else None; print('MARK_FORGE ' + (fs[0].key if fs else 'NONE') + ' ' + (loc.dbref if loc else '#0') + ' ' + (loc.key if loc else 'NONE'))`)
  log('forge probe: ' + forge)
  const fm = forge && forge.match(/MARK_FORGE (.+?) (#\d+) (.+)/)
  if (fm) {
    await pyMark(page, 'MARK_BS', `me.db._audit_bs = me.db.blacksmith; me.db.blacksmith = me.db.blacksmith or 1; print('MARK_BS' + ' ok')`)
    i = frames.length
    await typeCmd(page, `@tel ${fm[2]}`, 2200)
    await page.waitForTimeout(1500)
    const inv = await listSidebar(page)
    log(`forge room ${fm[3]} — sidebar: ` + inv.map(b => b.label).join(', '))
    await snap(page, 'forge')
    if (inv.some(b => b.label === 'Crafting')) {
      i = frames.length
      await clickSidebarButton(page, 'Crafting')
      const opened = await page.locator('[class*="crafting"]').first().waitFor({ state: 'visible', timeout: 5000 }).then(() => true).catch(() => false)
      await snap(page, 'forge-crafting-modal')
      record('forge', 'Crafting button', '__crafting_ui__', opened ? 'MODAL-OPENED' : 'NO-MODAL', framesSince(i).slice(0, 3).join(' | '))
      await closeAllModals(page)
    } else record('forge', 'Crafting', '__crafting_ui__', 'NOT-SHOWN', 'buttons: ' + inv.map(b => b.label).join(', '))
    if (inv.some(b => b.label === 'Repair')) {
      i = frames.length
      await clickSidebarButton(page, 'Repair')
      const ps = await handlePrompt(page, 'nonexistent-item')
      await page.waitForTimeout(900)
      record('forge', 'Repair button', `repair nonexistent-item (${ps})`,
        /is not available|Huh\?/i.test(framesSince(i).join(' ')) ? 'BROKEN-NO-COMMAND' : 'OK', framesSince(i).join(' | '))
    } else record('forge', 'Repair', 'repair', 'NOT-SHOWN', 'buttons: ' + inv.map(b => b.label).join(', '))
    await pyMark(page, 'MARK_BSR', `me.db.blacksmith = me.db._audit_bs or 0; del me.db._audit_bs; print('MARK_BSR' + ' ok')`)
  } else record('forge', '(context)', '', 'SKIPPED', forge || 'probe failed')

  // ── C: merchant context ──
  const merch = await pyMark(page, 'MARK_MERCH',
    `from typeclasses.objects import Merchant; ms=[o for o in Merchant.objects.all_family() if o.location]; print('MARK_MERCH ' + (ms[0].key if ms else 'NONE') + ' ' + (ms[0].location.dbref if ms else '#0') + ' ' + (ms[0].location.key if ms else 'NONE'))`)
  log('merchant probe: ' + merch)
  const mm = merch && merch.match(/MARK_MERCH (.+?) (#\d+) (.+)/)
  if (mm) {
    i = frames.length
    await typeCmd(page, `@tel ${mm[2]}`, 2200)
    await page.waitForTimeout(1500)
    const inv = await listSidebar(page)
    log(`merchant room ${mm[3]} (merchant ${mm[1]}) — sidebar: ` + inv.map(b => b.label).join(', '))
    await snap(page, 'merchant')
    if (inv.some(b => b.label === 'Shop / Trade')) {
      i = frames.length
      await clickSidebarButton(page, 'Shop / Trade')
      const opened = await page.locator('[class*="shop-modal"], [class*="shop"]').first().waitFor({ state: 'visible', timeout: 5000 }).then(() => true).catch(() => false)
      await snap(page, 'shop-modal')
      record('shop', 'Shop / Trade button', '__shop_ui__', opened ? 'MODAL-OPENED' : 'NO-MODAL', framesSince(i).slice(0, 2).join(' | '))
      await closeAllModals(page)
    } else record('shop', 'Shop / Trade', '', 'NOT-SHOWN', 'buttons: ' + inv.map(b => b.label).join(', '))
    if (inv.some(b => b.label === 'Browse')) {
      i = frames.length
      await clickSidebarButton(page, 'Browse')
      const ps = await handlePrompt(page, null)
      await page.waitForTimeout(900)
      // Browse has args_hint but no PROMPTS.browse — expect input-injection (no prompt, no send)
      const injected = await page.locator('.cmd-input').inputValue().catch(() => '')
      record('shop', 'Browse button', `prompt=${ps}, input="${injected}"`,
        framesSince(i).length ? 'SENT' : (injected ? 'INJECT-ONLY' : 'NO-FEEDBACK'), framesSince(i).join(' | '))
      await page.locator('.cmd-input').fill('')
    } else record('shop', 'Browse', 'browse', 'NOT-SHOWN', '')
    for (const lbl of ['Buy', 'Sell']) {
      if (inv.some(b => b.label === lbl)) {
        i = frames.length
        await clickSidebarButton(page, lbl)
        const ps = await handlePrompt(page, null)
        const injected = await page.locator('.cmd-input').inputValue().catch(() => '')
        record('shop', `${lbl} button`, `prompt=${ps}, input="${injected}"`, ps === 'cancelled' ? 'PROMPT-OK' : (injected ? 'INJECT-ONLY' : 'NO-EFFECT'), '')
        await page.locator('.cmd-input').fill('')
      } else record('shop', lbl, lbl.toLowerCase(), 'NOT-SHOWN', '')
    }
    // type browse directly
    i = frames.length
    await typeCmd(page, 'browse', 1500)
    record('shop', 'typed:browse', 'browse', /is not available|Huh\?/i.test(framesSince(i).join(' ')) ? 'BROKEN' : 'OK', framesSince(i).join(' | ').slice(0, 350))
  } else record('shop', '(context)', '', 'SKIPPED', merch || 'probe failed')

  // ── D: equip flow ──
  i = frames.length
  await typeCmd(page, `@tel #2050`, 2000)
  const spawnOut = await pyMark(page, 'MARK_SPAWN',
    `from evennia.prototypes.spawner import spawn; w=spawn('IRON_MEDIUM_WEAPON')[0]; w.move_to(me, quiet=True); print('MARK_SPAWN ' + w.dbref + ' :: ' + w.key)`)
  const spm = spawnOut && spawnOut.match(/MARK_SPAWN (#\d+) :: (.+?)( \||$)/)
  if (spm) {
    const wref = spm[1], wname = spm[2].trim()
    log(`spawned '${wname}' ${wref}`)
    await clickSidebarButton(page, 'Equip / Unequip')
    await page.waitForTimeout(1800)
    await snap(page, 'equip-modal')
    const card = page.locator('.equip-item-card', { hasText: new RegExp(wname, 'i') }).first()
    if (await card.count()) {
      const btn = card.locator('.equip-action-btn.equip').first()
      const btnCount = await card.locator('.equip-action-btn.equip').count()
      if (btnCount) {
        i = frames.length
        await btn.click()
        await page.waitForTimeout(1800)
        record('equip', `modal Equip click (${wname})`, 'equip ... [to right/left]', 'CLICKED', framesSince(i).join(' | '))
      } else record('equip', 'modal Equip button', '', 'NOT-FOUND', 'card present, no .equip-action-btn.equip')
    } else record('equip', 'modal item card', '', 'NOT-FOUND', `no card matching '${wname}'`)
    await closeAllModals(page)
    const slot1 = await pyMark(page, 'MARK_SLOT1', `print('MARK_SLOT1 ' + repr(me.db.right_slot) + ' // ' + repr(me.db.left_slot))`)
    record('equip', 'slots after modal equip', '@py', /iron/i.test(slot1 || '') ? 'EQUIPPED-OK' : 'NOT-EQUIPPED', slot1 || '')
    // typed unequip multi-word
    i = frames.length
    await typeCmd(page, `unequip ${wname}`, 1400)
    record('equip', `typed:unequip ${wname}`, `unequip ${wname}`, framesSince(i).length ? 'OK' : 'NO-FEEDBACK', framesSince(i).join(' | '))
    const slot2 = await pyMark(page, 'MARK_SLOT2', `print('MARK_SLOT2 ' + repr(me.db.right_slot) + ' // ' + repr(me.db.left_slot))`)
    record('equip', 'slots after typed unequip', '@py', /iron/i.test(slot2 || '') ? 'STILL-EQUIPPED' : 'UNEQUIPPED-OK', slot2 || '')
    // typed equip multi-word
    i = frames.length
    await typeCmd(page, `equip ${wname}`, 1400)
    record('equip', `typed:equip ${wname}`, `equip ${wname}`, framesSince(i).length ? 'OK' : 'NO-FEEDBACK', framesSince(i).join(' | '))
    const slot3 = await pyMark(page, 'MARK_SLOT3', `print('MARK_SLOT3 ' + repr(me.db.right_slot))`)
    record('equip', 'slots after typed equip', '@py', /iron/i.test(slot3 || '') ? 'EQUIPPED-OK' : 'NOT-EQUIPPED', slot3 || '')
    // cleanup
    const del = await pyMark(page, 'MARK_WDEL', `import evennia; ws=[o for o in me.contents if o.dbref=='${wref}']; [setattr(me.db,s,[]) for s in ('right_slot','left_slot') if (me.db.attributes.get(s) or None) is None] if False else None; me.db.right_slot=[]; me.db.left_slot=[]; me.db.weapon_level=0; [w.delete() for w in ws]; print('MARK_WDEL ' + str(len(ws)))`)
    record('cleanup', 'weapon deleted + slots cleared', '@py', del && /MARK_WDEL 1/.test(del) ? 'DONE' : 'CHECK', del || '')
  } else record('equip', 'spawn', '', 'FAILED', spawnOut || '')

  // ── E: combat context ──
  const chamber = await pyMark(page, 'MARK_CHAMBER',
    `import evennia; rs=[r for r in evennia.search_object('The Mine — Main Chamber') if hasattr(r,'exits')]; r=rs[0] if rs else None; ns=[(o.key, bool(o.db.is_aggressive), o.db.bleed_points) for o in (r.contents if r else []) if o.db.is_npc]; print('MARK_CHAMBER ' + (r.dbref if r else '#0') + ' ' + repr(ns))`)
  log('chamber probe: ' + chamber)
  const cm = chamber && chamber.match(/MARK_CHAMBER (#\d+) \[\('([^']+)'/)
  if (cm) {
    i = frames.length
    await typeCmd(page, `@tel ${cm[1]}`, 2000)
    await page.waitForTimeout(1200)
    const target = cm[2]
    i = frames.length
    await typeCmd(page, `strike ${target}`, 1800)
    await page.waitForTimeout(1500)
    const banner = await page.locator('.combat-banner').count()
    const inv = await listSidebar(page)
    log('combat sidebar: ' + inv.map(b => `${b.category}/${b.label}`).join(', '))
    await snap(page, 'combat-sidebar')
    record('combat', 'enter combat + sidebar', `strike ${target}`, banner ? 'COMBAT-UI-OK' : 'NO-BANNER',
      'combat buttons: ' + inv.filter(b => b.category === 'Combat').map(b => b.label).join(', ') + ' || ' + framesSince(i).slice(0, 3).join(' | '))
    if (inv.some(b => b.label === 'Cleave')) {
      i = frames.length
      await clickSidebarButton(page, 'Cleave')
      await handlePrompt(page, null)
      await page.waitForTimeout(900)
      record('combat', 'Cleave click', 'cleave (bare)', /Usage/i.test(framesSince(i).join(' ')) ? 'DEGRADED-USAGE-ERROR' : 'CHECK', framesSince(i).join(' | '))
    }
    if (inv.some(b => b.label === 'Skip Turn')) {
      i = frames.length
      await clickSidebarButton(page, 'Skip Turn')
      await page.waitForTimeout(1200)
      record('combat', 'Skip Turn click', 'skip', framesSince(i).length ? 'OK' : 'NO-FEEDBACK', framesSince(i).join(' | '))
    }
    i = frames.length
    await clickSidebarButton(page, 'Disengage')
    await page.waitForTimeout(1800)
    record('combat', 'Disengage click', 'disengage', framesSince(i).length ? 'OK' : 'NO-FEEDBACK', framesSince(i).join(' | '))
    // flee the room and scrub combat state
    await typeCmd(page, `@tel #2050`, 1800)
    const scrub = await pyMark(page, 'MARK_SCRUB',
      `import evennia; rs=[r for r in evennia.search_object('The Mine — Main Chamber') if hasattr(r,'exits')]; r=rs[0]; loop=r.db.combat_loop or []; (loop.remove(me) if me in loop else None); me.db.combat_turn=0; me.db.body=me.db.total_body; me.db.bleed_points=3; me.db.death_points=3; print('MARK_SCRUB ' + repr(loop))`)
    record('cleanup', 'combat scrub + heal', '@py', scrub ? 'DONE' : 'CHECK', scrub || '')
  } else record('combat', '(context)', '', 'SKIPPED', chamber || '')

  // ── final park + verify no stray iron weapons on Spencer ──
  const fin = await pyMark(page, 'MARK_FIN', `junk=[o for o in me.contents if 'iron medium' in o.key.lower()]; [o.delete() for o in junk]; print('MARK_FIN ' + me.location.key + ' junk=' + str(len(junk)) + ' right=' + repr(me.db.right_slot))`)
  record('cleanup', 'final park check', '@py', fin ? 'DONE' : 'CHECK', fin || '')
  await snap(page, 'final')

  log('\n========== FINDINGS ==========')
  for (const f of findings) log(`[${f.context}] ${f.button} | ${f.result}\n    ${f.evidence}`)
  log('\n========== CONSOLE ERRORS ==========')
  if (!consoleErrors.length) log('(none)')
  else consoleErrors.slice(0, 40).forEach(e => log(e))
  await browser.close()
}
main().catch(e => { console.error('FATAL', e); process.exit(1) })
