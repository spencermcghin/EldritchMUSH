/**
 * minimap-drag-verify.mjs — UAT live verify of the REDESIGNED minimap.
 * Changes under test:
 *   (a) ZOOMED IN on the player (not whole zone scaled to fit)
 *   (b) DRAGGABLE — click-drag the .minimap-canvas to pan the camera
 *   (c) The .minimap-header (⤢ glyph) is the BUTTON that opens .world-map-modal
 *   (d) Service dots removed from the minimap
 *   + camera FOLLOWS the player after a move (manual pan resets)
 *
 * Reuses httpCredentials + storageState auth-uat.json, logs in as "Spencer".
 * Run: node minimap-drag-verify.mjs
 */
import { chromium } from 'playwright'
import path from 'node:path'
import fs from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const SHOT_DIR = path.join(__dirname, 'screenshots')
const AUTH = path.join(__dirname, 'auth-uat.json')
const BASE = 'https://uat.eldritchmush.com'
const PLAY = BASE + '/play'
const CHAR = 'Spencer'
const HTTP_CREDS = { username: 'eldritch', password: 'VJ4ZxTRN_YLm' }

const frames = []
const consoleErrors = []
const shots = []
const log = (s) => console.log(s)
const lastFrames = (n = 12) => frames.slice(-n).map(f => f.text).join('\n')
const isEcho = (f) => /^(\s|<[^>]+>)*(&gt;|>){3}/.test(f) || f.includes('&gt;&gt;&gt;')
const clean = (s) => (s || '').replace(/<[^>]+>/g, ' ').replace(/\|\[?[0-9a-zA-Z\/]{1,3}/g, '').replace(/\s+/g, ' ').trim()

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
async function snap(page, name, locator = null) {
  await fs.mkdir(SHOT_DIR, { recursive: true })
  const p = path.join(SHOT_DIR, `${name}.png`)
  if (locator) await locator.screenshot({ path: p }).catch(async () => { await page.screenshot({ path: p }) })
  else await page.screenshot({ path: p })
  shots.push(p)
  log(`  [SHOT] ${p}`)
  return p
}

// Read minimap DOM: camera transform, node/edge counts, gold-X marker coords,
// service-dot presence, canvas bounding box.
async function readMinimap(page) {
  return page.evaluate(() => {
    const mm = document.querySelector('.minimap')
    if (!mm) return { present: false }
    const canvas = mm.querySelector('.minimap-canvas')
    const cam = mm.querySelector('g.minimap-camera') || mm.querySelector('.minimap-camera')
    const camTransform = cam ? (cam.getAttribute('transform') || '') : null
    const here = mm.querySelector('g.minimap-here') || mm.querySelector('.minimap-here')
    let marker = null
    if (here) {
      const tr = here.getAttribute('transform') || ''
      const m = tr.match(/translate\(\s*([-\d.]+)[ ,]+([-\d.]+)\s*\)/)
      if (m) marker = { x: parseFloat(m[1]), y: parseFloat(m[2]) }
    }
    const nodeCount = mm.querySelectorAll('.minimap-node').length
    const edgeCount = mm.querySelectorAll('.minimap-edge').length
    const xMarker = mm.querySelectorAll('.minimap-x').length
    // service dots: anything class containing 'service' inside the minimap
    const serviceDots = mm.querySelectorAll('[class*="service"]').length
    const header = mm.querySelector('.minimap-header')
    const headerBtn = mm.querySelector('.minimap-header button') || (header && header.tagName === 'BUTTON' ? header : null)
    const label = mm.querySelector('.minimap-label')?.textContent?.trim() || null
    const cb = canvas ? canvas.getBoundingClientRect() : (mm.getBoundingClientRect())
    return {
      present: true, label, camTransform, marker, nodeCount, edgeCount, xMarker, serviceDots,
      hasCanvas: !!canvas, hasHeaderBtn: !!headerBtn,
      canvasBox: { x: Math.round(cb.x), y: Math.round(cb.y), w: Math.round(cb.width), h: Math.round(cb.height) },
    }
  })
}

const results = []

async function main() {
  const browser = await chromium.launch({ headless: true })
  const ctx = await browser.newContext({
    viewport: { width: 1400, height: 900 },
    storageState: AUTH,
    httpCredentials: HTTP_CREDS,
  })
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

  log(`→ ${PLAY}`)
  await page.goto(PLAY, { waitUntil: 'domcontentloaded' })
  const playBtn = page.locator('a:has-text("Play now"), button:has-text("Play now"), a[href$="/play"]').first()
  if (await playBtn.count().catch(() => 0)) {
    const sb = await page.locator('.cmd-sidebar, .charsel-screen').first().count().catch(() => 0)
    if (!sb) { await playBtn.click().catch(() => {}); await page.waitForTimeout(1000) }
  }

  const winner = await Promise.race([
    page.locator('.cmd-sidebar').first().waitFor({ state: 'visible', timeout: 30000 }).then(() => 'game').catch(() => null),
    page.locator('.charsel-screen').first().waitFor({ state: 'visible', timeout: 30000 }).then(() => 'charsel').catch(() => null),
  ])
  if (!winner) { log('FATAL: login/play UI did not render.'); await snap(page, 'minimap-drag-fatal-no-ui'); await browser.close(); process.exit(2) }
  log(`  reached: ${winner}`)
  if (winner === 'charsel') {
    await page.locator('.status-label.connected').first().waitFor({ state: 'visible', timeout: 15000 }).catch(() => {})
    await page.waitForTimeout(500)
    const card = page.locator('.charsel-screen .charsel-card', { hasText: CHAR }).first()
    if (!(await card.count())) { log(`FATAL: no character card '${CHAR}'`); await snap(page, 'minimap-drag-fatal-no-char'); await browser.close(); process.exit(2) }
    await card.click()
    await page.waitForSelector('.cmd-sidebar', { timeout: 15000 })
  }
  await page.waitForTimeout(2000)
  // Confirm bundle hash
  const bundle = await page.evaluate(() => {
    const s = [...document.querySelectorAll('script[src]')].map(x => x.src).find(x => /index-[A-Za-z0-9_]+\.js/.test(x))
    return s ? (s.match(/index-[A-Za-z0-9_]+\.js/) || [null])[0] : null
  })
  log(`  bundle: ${bundle}`)
  // nudge map + room_meta to land
  await send(page, '__map_ui__', 800)
  await send(page, '__room_meta__', 1200)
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
    return r
  }

  const data = {}

  const readRoom = async () => {
    const i = frames.length
    await send(page, `@py import json; print('RMJSON'+json.dumps({'room': me.location.key, 'db': me.location.dbref, 'exits': [e.key for e in me.location.exits]}))`)
    const h = await waitFor(page, i, /RMJSON\{/, 8000)
    if (!h) return null
    const m = clean(h.text).match(/RMJSON(\{.*\})/)
    if (!m) return null
    try { return JSON.parse(m[1]) } catch { return null }
  }

  // ---- STEP 1: zoomed-in initial render ----
  await T('1-zoomed-in', async ({ note, fail, partial }) => {
    await snap(page, 'minimap-drag-1', page.locator('.cmd-sidebar, .character-status, .right-rail, .minimap').first())
    const mm = await readMinimap(page)
    data.initial = mm
    if (!mm.present) { fail('NO .minimap element present: ' + clean(lastFrames(4)).slice(0, 200)); return }
    note(`minimap present; label="${mm.label}"; nodes=${mm.nodeCount} edges=${mm.edgeCount} xMarker=${mm.xMarker} serviceDots=${mm.serviceDots}`)
    note(`canvas present=${mm.hasCanvas} box=${mm.canvasBox.w}x${mm.canvasBox.h} @(${mm.canvasBox.x},${mm.canvasBox.y})`)
    note(`camera transform="${mm.camTransform}"`)
    if (!mm.hasCanvas) fail('.minimap-canvas element NOT found')
    if (!mm.xMarker) fail('gold X (.minimap-x) NOT present')
    // zoomed-in heuristic: a small subset of rooms visible, not all ~19 Mystvale rooms
    if (mm.nodeCount >= 15) partial(`nodeCount=${mm.nodeCount} looks like the WHOLE zone (not zoomed in)`)
    else note(`nodeCount=${mm.nodeCount} → consistent with ZOOMED-IN view (neighbours only, not all ~19)`)
    // service dots removed
    if (mm.serviceDots > 0) fail(`service dots STILL present on minimap (count=${mm.serviceDots})`)
    else note('no service dots on minimap: OK (removed)')
    data.visibleNodes = mm.nodeCount
  })

  // ---- STEP 2: drag pans the camera, modal does NOT open ----
  await T('2-drag-pans-camera', async ({ note, fail, partial }) => {
    const before = await readMinimap(page)
    data.dragBefore = before.camTransform
    note(`camera BEFORE drag: "${before.camTransform}"`)
    const box = before.canvasBox
    if (!before.hasCanvas || !box.w) { fail('no .minimap-canvas to drag'); return }
    const cx = box.x + box.w / 2
    const cy = box.y + box.h / 2
    // mouse-based click-drag: down at center, move +60x +40y over several steps, up
    await page.mouse.move(cx, cy)
    await page.mouse.down()
    const steps = 6
    for (let s = 1; s <= steps; s++) {
      await page.mouse.move(cx + (60 * s) / steps, cy + (40 * s) / steps)
      await page.waitForTimeout(40)
    }
    await page.waitForTimeout(120)
    await page.mouse.up()
    await page.waitForTimeout(500)
    const after = await readMinimap(page)
    data.dragAfter = after.camTransform
    note(`camera AFTER drag:  "${after.camTransform}"`)
    const modalOpen = await page.locator('.world-map-modal').first().isVisible().catch(() => false)
    data.dragModalOpened = modalOpen
    await snap(page, 'minimap-drag-2', page.locator('.cmd-sidebar, .character-status, .right-rail, .minimap').first())
    if (before.camTransform === after.camTransform) {
      // try pointer events as a fallback before failing (some impls require pointer not mouse)
      note('mouse drag did not change transform; retrying with raw pointer events')
      await page.evaluate(({ cx, cy }) => {
        const cv = document.querySelector('.minimap-canvas')
        if (!cv) return
        const opts = (x, y, type) => new PointerEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, pointerId: 1, pointerType: 'mouse', button: 0, buttons: 1 })
        cv.dispatchEvent(opts(cx, cy, 'pointerdown'))
        for (let s = 1; s <= 6; s++) document.dispatchEvent(opts(cx + 10 * s, cy + 7 * s, 'pointermove'))
        document.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, clientX: cx + 60, clientY: cy + 42, pointerId: 1, button: 0, buttons: 0 }))
      }, { cx, cy })
      await page.waitForTimeout(500)
      const after2 = await readMinimap(page)
      data.dragAfter = after2.camTransform
      note(`camera AFTER pointer-event drag: "${after2.camTransform}"`)
      if (before.camTransform === after2.camTransform) fail('camera transform did NOT change after drag — map did not pan')
      else note('camera transform CHANGED after pointer-event drag: map PANNED OK')
    } else {
      note('camera transform CHANGED after mouse drag: map PANNED OK')
    }
    if (modalOpen) fail('World Map modal OPENED during drag (it should NOT)')
    else note('no .world-map-modal opened during drag: OK')
  })

  // ---- STEP 3: header click opens the world map modal ----
  await T('3-header-opens-modal', async ({ note, fail }) => {
    // ensure no modal currently open
    const pre = await page.locator('.world-map-modal').first().isVisible().catch(() => false)
    if (pre) { note('modal already open before header click; closing first'); await page.keyboard.press('Escape'); await page.waitForTimeout(400) }
    const headerBtn = page.locator('.minimap-header button').first()
    const hbCount = await headerBtn.count()
    if (!hbCount) {
      // fallback: header itself may be a button
      const hdr = page.locator('.minimap-header').first()
      if (!(await hdr.count())) { fail('no .minimap-header found'); return }
      note('.minimap-header has no inner <button>; clicking header element directly')
      await hdr.click()
    } else {
      await headerBtn.click()
    }
    const opened = await page.locator('.world-map-modal').first().waitFor({ state: 'visible', timeout: 8000 }).then(() => true).catch(() => false)
    data.headerOpened = opened
    await snap(page, 'minimap-drag-3')
    if (!opened) { fail('.world-map-modal did NOT open on header click'); return }
    const title = await page.locator('.world-map-title, .world-map-header').first().textContent().catch(() => '')
    note(`world map modal OPENED via header; title/header="${(title || '').trim().slice(0, 60)}"`)
    // close it
    const close = page.locator('.world-map-close').first()
    if (await close.count()) await close.click(); else await page.keyboard.press('Escape')
    await page.waitForTimeout(600)
    const stillOpen = await page.locator('.world-map-modal').first().isVisible().catch(() => false)
    if (stillOpen) { await page.keyboard.press('Escape'); await page.waitForTimeout(400) }
    const closedNow = await page.locator('.world-map-modal').first().isVisible().catch(() => false)
    note(closedNow ? 'WARN: modal still visible after close attempts' : 'modal closed: OK')
  })

  // ---- STEP 4: camera follows player after a move (pan resets) ----
  await T('4-camera-follows-move', async ({ note, fail, partial }) => {
    // First, manually pan so we KNOW the camera is off-center, then move and confirm it recenters.
    const start = await readRoom()
    if (!start) { fail('could not read room/exits'); return }
    note(`room="${start.room}" exits=${JSON.stringify(start.exits)}`)
    const exits = start.exits || []
    if (!exits.length) { fail('no exits — cannot test follow'); return }

    // pan the camera away from center
    const pre = await readMinimap(page)
    const box = pre.canvasBox
    const cx = box.x + box.w / 2, cy = box.y + box.h / 2
    await page.mouse.move(cx, cy); await page.mouse.down()
    for (let s = 1; s <= 6; s++) { await page.mouse.move(cx - 10 * s, cy - 7 * s); await page.waitForTimeout(35) }
    await page.mouse.up(); await page.waitForTimeout(400)
    const panned = await readMinimap(page)
    note(`after manual pan: camera="${panned.camTransform}" markerX-in-canvas=${panned.marker ? JSON.stringify(panned.marker) : '-'}`)
    data.pannedTransform = panned.camTransform

    // choose an exit (prefer north)
    const opts = exits
    let exitKey = ['north', 'south', 'east', 'west', 'out'].find(p => opts.some(o => o.toLowerCase() === p))
    exitKey = exitKey ? opts.find(o => o.toLowerCase() === exitKey) : opts[0]
    const j = frames.length
    await send(page, exitKey, 2400)
    await page.waitForTimeout(2000)
    await send(page, '__room_meta__', 1200)
    await page.waitForTimeout(1200)
    const now = await readRoom()
    const after = await readMinimap(page)
    data.afterMoveRoom = now ? now.room : '?'
    data.afterMoveTransform = after.camTransform
    note(`moved '${exitKey}' -> room="${data.afterMoveRoom}"; camera AFTER move="${after.camTransform}"`)
    await snap(page, 'minimap-drag-4', page.locator('.cmd-sidebar, .character-status, .right-rail, .minimap').first())

    // Confirm: the manual pan was reset (camera transform differs from the panned one)
    // and the gold-X is near canvas center. We approximate "centered" by mapping the
    // marker's viewBox coords through the camera onto the canvas and checking it sits
    // near the middle. Simpler robust check: the camera transform after the move differs
    // from the user-panned transform (i.e. it re-followed), and marker exists.
    if (!after.marker) { partial('no marker coords after move (cannot verify centering precisely)') }
    const panReset = after.camTransform !== panned.camTransform
    if (panReset) note('camera transform RESET/changed from the manual pan after moving: follow re-engaged OK')
    else fail('camera transform unchanged from manual pan after moving — did NOT re-follow the player')

    // marker-centering: compute marker screen position via camera transform and check proximity to canvas center.
    const centered = await page.evaluate(() => {
      const mm = document.querySelector('.minimap')
      const cv = mm && mm.querySelector('.minimap-canvas')
      const here = mm && (mm.querySelector('g.minimap-here') || mm.querySelector('.minimap-here'))
      const xEl = mm && mm.querySelector('.minimap-x')
      if (!cv || (!here && !xEl)) return null
      const el = xEl || here
      const eb = el.getBoundingClientRect()
      const cb = cv.getBoundingClientRect()
      const mx = eb.x + eb.width / 2, my = eb.y + eb.height / 2
      const ccx = cb.x + cb.width / 2, ccy = cb.y + cb.height / 2
      const dx = Math.abs(mx - ccx), dy = Math.abs(my - ccy)
      return { dx: Math.round(dx), dy: Math.round(dy), canvasW: Math.round(cb.width), canvasH: Math.round(cb.height) }
    })
    if (centered) {
      note(`gold-X screen offset from canvas center: dx=${centered.dx}px dy=${centered.dy}px (canvas ${centered.canvasW}x${centered.canvasH})`)
      const nearCenter = centered.dx <= centered.canvasW * 0.30 && centered.dy <= centered.canvasH * 0.35
      if (nearCenter) note('gold-X is near canvas CENTER after move: following the player OK')
      else partial(`gold-X not tightly centered (dx=${centered.dx},dy=${centered.dy}) — may still be settling`)
      data.centerOffset = centered
    }
  })

  // ---- STEP 5: console errors ----
  await T('5-console-errors', async ({ note, fail }) => {
    const uniq = [...new Set(consoleErrors)]
    if (!uniq.length) note('no pageerror / console.error captured: OK')
    else { uniq.slice(0, 20).forEach(e => note(e)); fail(`${uniq.length} console/page error(s) captured`) }
  })

  // ---- STEP 6: cleanup ----
  await T('6-cleanup', async ({ note }) => {
    await send(page, '@tel Mystvale Square', 2000)
    let i = frames.length
    await send(page, `@py print('MARK_CLEAN', me.location.key)`)
    const c = await waitFor(page, i, 'MARK_CLEAN', 6000)
    note('parked at: ' + clean(c ? c.text : 'no echo').replace(/.*MARK_CLEAN/, '').slice(0, 80))
  })

  await browser.close()

  log('\n\n========== VERDICTS ==========')
  for (const r of results) log(`${r.verdict.padEnd(8)} ${r.test}`)
  log('\n========== EVIDENCE ==========')
  log(`visibleNodes (zoomed view): ${data.visibleNodes}`)
  log(`drag BEFORE: ${data.dragBefore}`)
  log(`drag AFTER : ${data.dragAfter}`)
  log(`drag opened modal? ${data.dragModalOpened}`)
  log(`header opened modal? ${data.headerOpened}`)
  log(`panned transform : ${data.pannedTransform}`)
  log(`afterMove room   : ${data.afterMoveRoom}`)
  log(`afterMove transform: ${data.afterMoveTransform}`)
  if (data.centerOffset) log(`afterMove gold-X center offset: dx=${data.centerOffset.dx} dy=${data.centerOffset.dy} (canvas ${data.centerOffset.canvasW}x${data.centerOffset.canvasH})`)
  log('\n========== CONSOLE ERRORS ==========')
  if (!consoleErrors.length) log('(none)')
  else [...new Set(consoleErrors)].slice(0, 40).forEach((e) => log('  ' + e))
  log('\n========== SCREENSHOTS ==========')
  shots.forEach((s) => log('  ' + s))
  process.exit(results.some((r) => r.verdict === 'FAIL') ? 1 : 0)
}

main().catch((e) => { console.error('FATAL', e); process.exit(2) })
