/**
 * worldmap-cleanup-verify.mjs — focused UAT verify of the world-map wheel-zoom
 * console-warning cleanup.
 *
 * Under test:
 *   - Wheel zoom switched from React onWheel -> native non-passive
 *     addEventListener('wheel', handler, {passive:false}).
 *   - The "Unable to preventDefault inside passive event listener" console
 *     error/warning must now be GONE.
 *   - Zoom must still: change scale (in & out), clamp (0.6–2.5),
 *     pointer-anchor.
 *   - No page scroll on wheel-over-map.
 *   - Labels / drag-pan / current-room gold plate still intact.
 *
 * Reuses httpCredentials + storageState auth-uat.json, logs in as "Spencer".
 * Run: node worldmap-cleanup-verify.mjs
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

// Capture EVERYTHING: console.error, console.warn, pageerror.
const consoleMsgs = [] // { kind, text }
const shots = []
const log = (s) => console.log(s)

const FLUSH_SHIM = "import sys as _ss; _ss.stdout.flush = (lambda *a: None); _ss.stderr.flush = (lambda *a: None); "
async function send(page, cmd, settle = 700) {
  if (cmd.startsWith('@py ')) cmd = '@py ' + FLUSH_SHIM + cmd.slice(4)
  const input = page.locator('.cmd-input').first()
  await input.click(); await input.fill(cmd); await input.press('Enter')
  await page.waitForTimeout(settle)
}
async function snap(page, name, locator = null) {
  await fs.mkdir(SHOT_DIR, { recursive: true })
  const p = path.join(SHOT_DIR, `${name}.png`)
  if (locator) await locator.screenshot({ path: p }).catch(async () => { await page.screenshot({ path: p }) })
  else await page.screenshot({ path: p })
  shots.push(p); log(`  [SHOT] ${p}`); return p
}

// Read the camera transform + a few sanity bits from the modal.
async function readMap(page) {
  return page.evaluate(() => {
    const modal = document.querySelector('.world-map-modal')
    if (!modal) return { present: false }
    const r = (s) => modal.querySelector(s)
    const ra = (s) => [...modal.querySelectorAll(s)]
    const svg = r('.map-svg') || r('svg')
    const cam = r('.map-pan-group') || r('.map-camera') || r('g.map-camera')
    const camT = cam ? (cam.getAttribute('transform') || '') : null
    const canvas = r('.map-svg-wrap') || r('.map-canvas') || svg
    const cb = canvas ? canvas.getBoundingClientRect() : null
    const hereLabelEl = r('.map-node-here-label')
    const cartoucheTexts = ra('text.map-cartouche-text').map(e => (e.textContent || '').replace(/\s+/g, ' ').trim()).filter(Boolean)
    const readText = (el) => (el.textContent || '').replace(/\s+/g, ' ').trim()
    return {
      present: true,
      camTransform: camT,
      canvasBox: cb ? { x: Math.round(cb.x), y: Math.round(cb.y), w: Math.round(cb.width), h: Math.round(cb.height) } : null,
      hasHereLabel: !!hereLabelEl,
      hereText: hereLabelEl ? readText(hereLabelEl) : null,
      cartoucheCount: cartoucheTexts.length,
      cartoucheSample: cartoucheTexts.slice(0, 30),
      nodeCount: ra('.map-node-circle').length,
    }
  })
}

const scaleOf = (t) => { const m = t && t.match(/scale\(\s*([-\d.]+)/); return m ? parseFloat(m[1]) : null }
const translateOf = (t) => {
  const m = t && t.match(/translate\(\s*([-\d.]+)[ ,]+([-\d.]+)/)
  return m ? { x: parseFloat(m[1]), y: parseFloat(m[2]) } : null
}

// Dispatch a native wheel event at a screen point inside the map.
// IMPORTANT: the app attaches its non-passive wheel listener to the <svg>
// element itself (svgRef), NOT the .map-svg-wrap div. So we must dispatch the
// event ON the <svg> (or a descendant) for it to reach the listener. We aim at
// the element under the point and walk up to the nearest <svg> inside the modal.
async function nativeWheel(page, x, y, deltaY) {
  return page.evaluate(({ x, y, deltaY }) => {
    const modal = document.querySelector('.world-map-modal')
    const svg = (modal && (modal.querySelector('.map-svg') || modal.querySelector('svg'))) || null
    let target = document.elementFromPoint(x, y)
    // prefer dispatching on the svg (where the listener lives) or a descendant of it
    if (svg && (!target || !svg.contains(target))) target = svg
    if (!target) return { dispatched: false }
    const before = window.scrollY
    const ev = new WheelEvent('wheel', {
      bubbles: true, cancelable: true,
      clientX: x, clientY: y,
      deltaY, deltaMode: 0,
    })
    const notCancelled = target.dispatchEvent(ev)
    const cn = target.className
    const cls = (cn && cn.baseVal !== undefined) ? '.' + cn.baseVal : (typeof cn === 'string' && cn ? '.' + cn.split(' ')[0] : '')
    return {
      dispatched: true,
      defaultPrevented: ev.defaultPrevented,
      cancelled: !notCancelled,
      scrollYBefore: before,
      scrollYAfter: window.scrollY,
      targetTag: target.tagName + cls,
    }
  }, { x, y, deltaY })
}

// Cross-check with Playwright's REAL trusted wheel (goes through hit-testing).
async function realWheel(page, x, y, deltaY) {
  await page.mouse.move(x, y)
  await page.mouse.wheel(0, deltaY)
}

async function openMap(page) {
  const expand = page.locator('.minimap-expand').first()
  if (await expand.count()) await expand.click()
  else {
    const headerBtn = page.locator('.minimap-header button').first()
    if (await headerBtn.count()) await headerBtn.click()
    else await page.locator('.minimap-header, .minimap').first().click()
  }
  const opened = await page.locator('.world-map-modal').first().waitFor({ state: 'visible', timeout: 8000 }).then(() => true).catch(() => false)
  await page.waitForTimeout(1400)
  const roomMapTab = page.locator('.map-tab-btn', { hasText: 'Room Map' }).first()
  if (await roomMapTab.count()) { await roomMapTab.click().catch(() => {}); await page.waitForTimeout(900) }
  return opened
}
async function closeMap(page) {
  const close = page.locator('.world-map-close').first()
  if (await close.count()) await close.click(); else await page.keyboard.press('Escape')
  await page.waitForTimeout(500)
}

const results = []
const data = {}

async function main() {
  const browser = await chromium.launch({ headless: true })
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 }, storageState: AUTH, httpCredentials: HTTP_CREDS })
  const page = await ctx.newPage()
  // capture from page-load onward
  page.on('pageerror', (e) => consoleMsgs.push({ kind: 'pageerror', text: e.message }))
  page.on('console', (m) => {
    const t = m.type()
    if (t === 'error') consoleMsgs.push({ kind: 'console.error', text: m.text() })
    else if (t === 'warning' || t === 'warn') consoleMsgs.push({ kind: 'console.warn', text: m.text() })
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
  if (!winner) { log('FATAL: login/play UI did not render.'); await snap(page, 'wm-cleanup-fatal'); await browser.close(); process.exit(2) }
  log(`  reached: ${winner}`)
  if (winner === 'charsel') {
    await page.locator('.status-label.connected').first().waitFor({ state: 'visible', timeout: 15000 }).catch(() => {})
    await page.waitForTimeout(500)
    const card = page.locator('.charsel-screen .charsel-card', { hasText: CHAR }).first()
    if (!(await card.count())) { log(`FATAL: no character card '${CHAR}'`); await browser.close(); process.exit(2) }
    await card.click(); await page.waitForSelector('.cmd-sidebar', { timeout: 15000 })
  }
  await page.waitForTimeout(2000)
  const bundle = await page.evaluate(() => {
    const s = [...document.querySelectorAll('script[src]')].map(x => x.src).find(x => /index-[A-Za-z0-9_-]+\.js/.test(x))
    return s ? (s.match(/index-[A-Za-z0-9_-]+\.js/) || [null])[0] : null
  })
  data.bundle = bundle
  log(`  bundle: ${bundle}`)

  await send(page, '@tel Mystvale Square', 1800)
  await page.waitForTimeout(1000)

  const T = async (name, fn) => {
    log(`\n===== ${name} =====`)
    const r = { test: name, verdict: 'PASS', notes: [] }
    results.push(r)
    const note = (s) => { r.notes.push(s); log(`  ${s}`) }
    const fail = (s) => { r.verdict = 'FAIL'; note(`FAIL: ${s}`) }
    const partial = (s) => { if (r.verdict === 'PASS') r.verdict = 'PARTIAL'; note(`PARTIAL: ${s}`) }
    try { await fn({ note, fail, partial }) } catch (e) { r.verdict = 'FAIL'; note(`EXCEPTION: ${e.message}`) }
    return r
  }

  // ---- 1: open map + baseline sanity ----
  await T('1-open-and-sanity', async ({ note, fail, partial }) => {
    const opened = await openMap(page)
    if (!opened) { fail('.world-map-modal did NOT open'); await snap(page, 'wm-cleanup-open-failed'); return }
    const m = await readMap(page)
    data.baseline = m
    note(`modal open; nodes=${m.nodeCount}; cartouches=${m.cartoucheCount}; camera="${m.camTransform}"`)
    note(`current-room here-label present=${m.hasHereLabel}; text=${JSON.stringify(m.hereText)}`)
    const hasMarketLabel = m.cartoucheSample.some(t => /MYSTVALE MARKETPLACE/i.test(t)) || /MYSTVALE MARKETPLACE/i.test(m.hereText || '')
    note(`cartouche label sample: ${JSON.stringify(m.cartoucheSample.slice(0, 12))}`)
    note(`"THE MYSTVALE MARKETPLACE" label present somewhere=${hasMarketLabel}`)
    data.marketLabelPresent = hasMarketLabel
    if (m.nodeCount === 0) fail('no nodes rendered')
    if (m.cartoucheCount === 0) partial('no cartouche labels rendered')
    if (!m.hasHereLabel) partial('no current-room gold plate (here-label) found')
  })

  // ---- 2: native wheel zoom in/out + preventDefault proof + no page scroll ----
  await T('2-wheel-zoom', async ({ note, fail, partial }) => {
    const before = await readMap(page)
    const box = before.canvasBox
    if (!box || !box.w) { fail('no canvas box to interact with'); return }
    const cx = Math.round(box.x + box.w / 2), cy = Math.round(box.y + box.h / 2)
    const z0 = scaleOf(before.camTransform)
    note(`camera BEFORE: "${before.camTransform}" (scale=${z0})`)

    // --- (a) preventDefault proof: synthetic wheel dispatched ON the <svg>
    //     (where the app's non-passive listener actually lives) ---
    const probe = await nativeWheel(page, cx, cy, -200)
    data.wheelProbe = probe
    note(`synthetic-wheel probe: target=${probe.targetTag}; defaultPrevented=${probe.defaultPrevented}; cancelled=${probe.cancelled}; scrollY ${probe.scrollYBefore}->${probe.scrollYAfter}`)
    if (probe.defaultPrevented) note('non-passive listener called preventDefault() (defaultPrevented=true): OK')
    else partial('synthetic wheel on <svg> not defaultPrevented — listener may bind elsewhere; relying on real-wheel page-scroll check')

    // --- (b) drive real zoom with Playwright trusted wheel + watch page scroll ---
    const scrollBefore = await page.evaluate(() => window.scrollY)
    for (let i = 0; i < 6; i++) { await realWheel(page, cx, cy, -200); await page.waitForTimeout(120) }
    await page.waitForTimeout(300)
    const zinMap = await readMap(page)
    const z1 = scaleOf(zinMap.camTransform)
    const scrollAfter = await page.evaluate(() => window.scrollY)
    const scrolled = scrollAfter !== scrollBefore
    note(`camera AFTER wheel-IN: "${zinMap.camTransform}" (scale=${z1}); page scrollY ${scrollBefore}->${scrollAfter}`)
    data.zoomIn = { z0, z1 }
    data.pageScrolledOnWheel = scrolled

    if (z0 != null && z1 != null) {
      if (z1 > z0 + 0.005) note(`wheel ZOOMED IN (scale ${z0} -> ${z1}): OK`)
      else if (z1 < z0 - 0.005) partial(`wheel went OPPOSITE on zoom-in (scale decreased ${z0}->${z1})`)
      else fail(`scale did NOT change on wheel-in (${z0} -> ${z1}) — zoom not wired`)
    } else partial('could not read scale from transform on zoom-in')

    if (scrolled) fail(`PAGE SCROLLED during wheel-over-map (scrollY ${scrollBefore}->${scrollAfter}) — preventDefault not stopping scroll`)
    else note('page did NOT scroll on wheel-over-map: OK')

    await snap(page, 'worldmap-cleanup-zoomed-in')

    // --- WHEEL OUT (deltaY positive), real trusted wheel ---
    for (let i = 0; i < 6; i++) { await realWheel(page, cx, cy, 200); await page.waitForTimeout(120) }
    await page.waitForTimeout(300)
    const zoutMap = await readMap(page)
    const z2 = scaleOf(zoutMap.camTransform)
    note(`camera AFTER wheel-OUT: "${zoutMap.camTransform}" (scale=${z2})`)
    data.zoomOut = { z1, z2 }
    if (z1 != null && z2 != null) {
      if (z2 < z1 - 0.005) note(`wheel ZOOMED OUT (scale ${z1} -> ${z2}): OK`)
      else partial(`scale did not decrease on wheel-out (${z1} -> ${z2})`)
    }
  })

  // ---- 3: clamp range (0.6 – 2.5) ----
  await T('3-clamp', async ({ note, fail, partial }) => {
    const m0 = await readMap(page)
    const box = m0.canvasBox
    const cx = Math.round(box.x + box.w / 2), cy = Math.round(box.y + box.h / 2)
    // hammer zoom IN
    for (let i = 0; i < 40; i++) { await realWheel(page, cx, cy, -300); await page.waitForTimeout(20) }
    await page.waitForTimeout(300)
    const mMax = await readMap(page)
    const sMax = scaleOf(mMax.camTransform)
    note(`scale after hard zoom-IN: ${sMax}`)
    data.sMax = sMax
    // hammer zoom OUT
    for (let i = 0; i < 60; i++) { await realWheel(page, cx, cy, 300); await page.waitForTimeout(18) }
    await page.waitForTimeout(300)
    const mMin = await readMap(page)
    const sMin = scaleOf(mMin.camTransform)
    note(`scale after hard zoom-OUT: ${sMin}`)
    data.sMin = sMin

    if (sMax == null || sMin == null) { partial('could not read clamp scales'); return }
    if (sMax <= 0 || sMin <= 0) { fail(`zoom INVERTED (scale <= 0): max=${sMax} min=${sMin}`); return }
    // expected clamp 0.6 .. 2.5 (allow small float slop)
    if (sMax > 2.5 + 0.05) partial(`max scale ${sMax} exceeds expected upper clamp 2.5`)
    else note(`upper clamp ~${sMax} (<= 2.5): OK`)
    if (sMin < 0.6 - 0.05) partial(`min scale ${sMin} below expected lower clamp 0.6`)
    else note(`lower clamp ~${sMin} (>= 0.6): OK`)
  })

  // ---- 4: pointer-anchored zoom (zoom at off-center point shifts translate) ----
  await T('4-pointer-anchor', async ({ note, fail, partial }) => {
    // reset to a mid zoom first: zoom all the way out then a few in at center
    const m0 = await readMap(page)
    const box = m0.canvasBox
    // pick an OFF-CENTER anchor (upper-left quadrant)
    const ax = Math.round(box.x + box.w * 0.30), ay = Math.round(box.y + box.h * 0.30)
    const before = await readMap(page)
    const t0 = translateOf(before.camTransform); const s0 = scaleOf(before.camTransform)
    note(`anchor=(${ax},${ay}); before translate=${JSON.stringify(t0)} scale=${s0}`)
    // zoom in a few notches AT the off-center anchor
    for (let i = 0; i < 4; i++) { await realWheel(page, ax, ay, -200); await page.waitForTimeout(120) }
    await page.waitForTimeout(300)
    const after = await readMap(page)
    const t1 = translateOf(after.camTransform); const s1 = scaleOf(after.camTransform)
    note(`after translate=${JSON.stringify(t1)} scale=${s1}`)
    data.anchor = { t0, s0, t1, s1, ax, ay }
    if (s0 == null || s1 == null || t0 == null || t1 == null) { partial('could not read transform for anchor test'); return }
    const scaleChanged = Math.abs(s1 - s0) > 0.005
    const translateChanged = Math.abs(t1.x - t0.x) > 0.5 || Math.abs(t1.y - t0.y) > 0.5
    if (!scaleChanged) { partial('scale did not change during anchor test (maybe clamped at max)'); return }
    if (translateChanged) note('translate shifted while zooming at off-center point → pointer-anchored zoom: OK')
    else partial('translate did NOT change while zooming off-center — zoom may be anchoring to center, not pointer')
  })

  // ---- 5: drag-pan still works ----
  await T('5-drag-pan', async ({ note, fail, partial }) => {
    const before = await readMap(page)
    const box = before.canvasBox
    if (!box || !box.w) { fail('no canvas box'); return }
    const cx = box.x + box.w / 2, cy = box.y + box.h / 2
    note(`camera BEFORE pan: "${before.camTransform}"`)
    await page.mouse.move(cx, cy); await page.mouse.down()
    for (let s = 1; s <= 6; s++) { await page.mouse.move(cx + 18 * s, cy + 12 * s); await page.waitForTimeout(35) }
    await page.mouse.up(); await page.waitForTimeout(400)
    let after = await readMap(page)
    let panned = before.camTransform !== after.camTransform
    if (!panned) {
      await page.evaluate(({ cx, cy }) => {
        const cv = document.querySelector('.map-svg-wrap') || document.querySelector('.map-svg') || document.querySelector('.world-map-modal svg')
        if (!cv) return
        const ev = (x, y, type, buttons) => new PointerEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, pointerId: 1, pointerType: 'mouse', button: 0, buttons })
        cv.dispatchEvent(ev(cx, cy, 'pointerdown', 1))
        for (let s = 1; s <= 6; s++) document.dispatchEvent(ev(cx + 16 * s, cy + 10 * s, 'pointermove', 1))
        document.dispatchEvent(ev(cx + 96, cy + 60, 'pointerup', 0))
      }, { cx, cy })
      await page.waitForTimeout(400)
      after = await readMap(page)
      panned = before.camTransform !== after.camTransform
    }
    note(`camera AFTER pan: "${after.camTransform}"`)
    data.panned = panned
    if (panned) note('camera transform CHANGED after drag → map PANS: OK')
    else fail('camera transform unchanged after drag — map did not pan')
    await snap(page, 'worldmap-cleanup')
  })

  // ---- 6: console audit (the headline) ----
  await T('6-console-clean', async ({ note, fail, partial }) => {
    const all = consoleMsgs
    const passive = all.filter(m => /preventDefault inside passive/i.test(m.text))
    data.passiveCount = passive.length
    data.allConsole = all
    note(`total console.error/warn/pageerror captured during session: ${all.length}`)
    if (passive.length) {
      fail(`passive-preventDefault message STILL present (${passive.length}x): ${JSON.stringify(passive[0].text)}`)
    } else {
      note('passive-preventDefault warning is GONE: OK')
    }
    if (!all.length) note('console fully CLEAN (no error/warn/pageerror at all): OK')
    else {
      // de-dupe for display
      const seen = new Map()
      for (const m of all) { const k = m.kind + '|' + m.text; seen.set(k, (seen.get(k) || 0) + 1) }
      ;[...seen.entries()].slice(0, 40).forEach(([k, n]) => note(`[${n}x] ${k.split('|')[0]}: ${k.split('|').slice(1).join('|')}`))
    }
  })

  // ---- 7: cleanup ----
  await T('7-cleanup', async ({ note }) => {
    await closeMap(page)
    const stillOpen = await page.locator('.world-map-modal').first().isVisible().catch(() => false)
    note(stillOpen ? 'WARN: modal still open after close' : 'modal closed: OK')
    await send(page, '@tel Mystvale Square', 1800)
    note('teleported back to Mystvale Square')
  })

  await browser.close()

  log('\n\n========== VERDICTS ==========')
  for (const r of results) log(`${r.verdict.padEnd(8)} ${r.test}`)
  log('\n========== KEY EVIDENCE ==========')
  log(`bundle: ${data.bundle}`)
  if (data.zoomIn) log(`zoom IN:  scale ${data.zoomIn.z0} -> ${data.zoomIn.z1}`)
  if (data.zoomOut) log(`zoom OUT: scale ${data.zoomOut.z1} -> ${data.zoomOut.z2}`)
  log(`clamp: max=${data.sMax} min=${data.sMin} (expected 0.6 .. 2.5)`)
  if (data.anchor) log(`anchor: scale ${data.anchor.s0}->${data.anchor.s1}; translate ${JSON.stringify(data.anchor.t0)}->${JSON.stringify(data.anchor.t1)}`)
  log(`wheel defaultPrevented(probe)=${data.wheelProbe ? data.wheelProbe.defaultPrevented : '?'}; cancelledIn=${data.cancelledIn}`)
  log(`page scrolled on wheel: ${data.pageScrolledOnWheel ? 'YES (BAD)' : 'no'}`)
  log(`drag pan: ${data.panned ? 'YES' : 'NO'}`)
  log(`market label present: ${data.marketLabelPresent}; here-label: ${JSON.stringify(data.baseline && data.baseline.hereText)}`)
  log('\n========== CONSOLE (error/warn/pageerror) ==========')
  if (!consoleMsgs.length) log('(clean — none)')
  else {
    const seen = new Map()
    for (const m of consoleMsgs) { const k = m.kind + '|' + m.text; seen.set(k, (seen.get(k) || 0) + 1) }
    ;[...seen.entries()].forEach(([k, n]) => log(`  [${n}x] ${k.split('|')[0]}: ${k.split('|').slice(1).join('|')}`))
  }
  log(`passive-preventDefault occurrences: ${data.passiveCount}`)
  log('\n========== SCREENSHOTS ==========')
  shots.forEach((s) => log('  ' + s))
  process.exit(results.some((r) => r.verdict === 'FAIL') ? 1 : 0)
}

main().catch((e) => { console.error('FATAL', e); process.exit(2) })
