/**
 * worldmap-redesign-verify.mjs — UAT live verify of the REDESIGNED full World Map modal.
 * Under test:
 *   (a) Each room node shows its NAME inline ("cartouche" label) + service glyphs (🪙/⚖/⚒)
 *   (b) Current room is a gold ✦ NAME ✦ plate
 *   (c) Numbered LOCATIONS sidebar REMOVED; map reflows full-width
 *   (d) PAN (drag) + ZOOM (wheel) capable, auto-fit per zone, zoom clamps
 *   (e) Zone tabs, current-room highlight, service legend KEPT; zone tints
 *
 * Reuses httpCredentials + storageState auth-uat.json, logs in as "Spencer".
 * Run: node worldmap-redesign-verify.mjs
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

const consoleErrors = []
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

// Deep DOM inspection of the world-map modal: zone tabs, label readability,
// sidebar presence, legend, camera transform, current-room plate, tints.
async function readMap(page) {
  return page.evaluate(() => {
    const modal = document.querySelector('.world-map-modal')
    if (!modal) return { present: false }
    const r = (s) => modal.querySelector(s)
    const ra = (s) => [...modal.querySelectorAll(s)]
    const svg = r('.map-svg') || r('svg')
    const vb = svg ? svg.getAttribute('viewBox') : null
    // camera (d3-zoom): the pan-group carries translate(...) scale(k)
    const cam = r('.map-pan-group') || r('.map-camera') || r('g.map-camera')
    const camT = cam ? (cam.getAttribute('transform') || '') : null
    // canvas / draggable surface = the svg-wrap or svg itself
    const canvas = r('.map-svg-wrap') || r('.map-canvas') || svg
    const cb = canvas ? canvas.getBoundingClientRect() : null
    // ZONE tabs = .map-zone-btn (NOT .map-tab-btn which is the view-mode toggle)
    const tabs = ra('.map-zone-btn').map(t => ({
      text: (t.textContent || '').replace(/\s+/g, ' ').trim(),
      count: parseInt((t.querySelector('.map-zone-count')?.textContent || '').trim()) || 0,
      active: /\bactive\b/.test(t.className),
    }))
    const viewTabs = ra('.map-tab-btn').map(t => ({ text: (t.textContent || '').trim(), active: /\bactive\b/.test(t.className) }))
    // nodes
    const nodes = ra('.map-node-circle')
    // current-room plate: <text class="map-node-here-label">✦ NAME ✦</text>
    const hereLabelEl = r('.map-node-here-label')
    // cartouche groups (non-current room labels)
    const cartouches = ra('g.map-cartouche')
    const readText = (el) => (el.textContent || '').replace(/\s+/g, ' ').trim()
    // collect rendered label strings + boxes (cartouche-text + here-label)
    const labelEls = [...ra('text.map-cartouche-text'), ...(hereLabelEl ? [hereLabelEl] : [])]
    const labelData = labelEls.map(el => {
      const b = el.getBoundingClientRect()
      const txt = readText(el)
      const style = getComputedStyle(el)
      const opacity = parseFloat(style.opacity || '1')
      const carto = el.closest('g.map-cartouche')
      return {
        text: txt,
        crowded: carto ? /\bcrowded\b/.test(carto.className.baseVal || carto.getAttribute('class') || '') : false,
        ellipsis: /…/.test(txt) || /\.\.\.$/.test(txt),
        faded: opacity < 0.55,
        opacity: Math.round(opacity * 100) / 100,
        here: /✦/.test(txt),
        x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width), h: Math.round(b.height),
        visible: b.width > 0 && b.height > 0,
      }
    }).filter(l => l.text)
    // app's own collision flag: cartouches tagged .crowded
    const crowdedCartouches = cartouches.filter(c => /\bcrowded\b/.test((c.getAttribute('class') || ''))).length
    let plate = null
    if (hereLabelEl) plate = { text: readText(hereLabelEl) }
    else { const sl = labelData.find(l => /✦/.test(l.text)); if (sl) plate = { text: sl.text } }
    // legend
    const legend = r('.map-legend')
    const legendText = legend ? (legend.textContent || '').replace(/\s+/g, ' ').trim() : null
    const legendItems = ra('.map-legend-item').map(e => (e.textContent || '').replace(/\s+/g, ' ').trim())
    // sidebar (the removed numbered LOCATIONS list)
    const sidebar = r('[class*="locations"], ol[class*="location"]')
    const numberedItems = ra('li, [class*="location-item"]').map(e => (e.textContent || '').trim()).filter(t => /^\d+[.\)]/.test(t))
    // zone tints: distinct fill colors among node circles
    const fills = new Set(nodes.map(n => getComputedStyle(n).fill).filter(Boolean))
    const modalBox = modal.getBoundingClientRect()
    return {
      present: true, viewBox: vb, camTransform: camT,
      canvasBox: cb ? { x: Math.round(cb.x), y: Math.round(cb.y), w: Math.round(cb.width), h: Math.round(cb.height) } : null,
      modalBox: { w: Math.round(modalBox.width), h: Math.round(modalBox.height) },
      tabs, viewTabs, nodeCount: nodes.length, cartoucheCount: cartouches.length,
      labels: labelData, crowdedCartouches,
      plate, legendText, legendItems, hasLegend: !!legend,
      hasSidebar: !!sidebar, numberedItems,
      distinctNodeFills: [...fills], fillCount: fills.size,
      hasHereLabel: !!hereLabelEl,
    }
  })
}

// Overlap analysis: count label pairs whose bounding boxes intersect.
function overlapStats(labels) {
  const vis = labels.filter(l => l.visible && l.text && l.w > 0)
  let overlapping = 0
  const overlapped = new Set()
  for (let i = 0; i < vis.length; i++) {
    for (let j = i + 1; j < vis.length; j++) {
      const a = vis[i], b = vis[j]
      const ix = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x))
      const iy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y))
      if (ix > 1 && iy > 1) {
        const area = ix * iy
        const minArea = Math.min(a.w * a.h, b.w * b.h)
        if (area > minArea * 0.20) { overlapping++; overlapped.add(i); overlapped.add(j) }
      }
    }
  }
  const ellipsis = vis.filter(l => l.ellipsis).length
  const faded = vis.filter(l => l.faded).length
  const clean = vis.filter((l, idx) => !overlapped.has(idx) && !l.ellipsis && !l.faded).length
  return { total: vis.length, overlappingPairs: overlapping, labelsInvolvedInOverlap: overlapped.size, ellipsis, faded, clean }
}

async function openMap(page) {
  // header ⤢ button (.minimap-expand) opens the modal
  const expand = page.locator('.minimap-expand').first()
  if (await expand.count()) await expand.click()
  else {
    const headerBtn = page.locator('.minimap-header button').first()
    if (await headerBtn.count()) await headerBtn.click()
    else await page.locator('.minimap-header, .minimap').first().click()
  }
  const opened = await page.locator('.world-map-modal').first().waitFor({ state: 'visible', timeout: 8000 }).then(() => true).catch(() => false)
  await page.waitForTimeout(1400)
  // make sure we're on the interactive "Room Map" view tab, not the static world image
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

async function main() {
  const browser = await chromium.launch({ headless: true })
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 }, storageState: AUTH, httpCredentials: HTTP_CREDS })
  const page = await ctx.newPage()
  page.on('pageerror', (e) => consoleErrors.push(`pageerror: ${e.message}`))
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(`console.error: ${m.text()}`) })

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
  if (!winner) { log('FATAL: login/play UI did not render.'); await snap(page, 'wm-fatal-no-ui'); await browser.close(); process.exit(2) }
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
  log(`  bundle: ${bundle}`)
  // ensure we start in Mystvale Square so the default view is the Mystvale zone
  await send(page, '@tel Mystvale Square', 1800)
  await send(page, '__map_ui__', 800)
  await send(page, '__room_meta__', 1200)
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
  const data = {}

  // ---- 1: open + Mystvale readability ----
  await T('1-mystvale-readability', async ({ note, fail, partial }) => {
    const opened = await openMap(page)
    if (!opened) { fail('.world-map-modal did NOT open'); await snap(page, 'wm-open-failed'); return }
    await snap(page, 'worldmap-1-mystvale')
    const m = await readMap(page)
    data.mystvale = m
    note(`modal open; viewBox=${m.viewBox}; modal=${m.modalBox.w}x${m.modalBox.h}; canvas=${m.canvasBox ? m.canvasBox.w + 'x' + m.canvasBox.h : '-'}`)
    note(`view tabs: ${JSON.stringify(m.viewTabs.map(t => t.text + (t.active ? '*' : '')))}`)
    note(`zone tabs: ${JSON.stringify(m.tabs.map(t => t.text + (t.active ? '*' : '')))}`)
    note(`nodes=${m.nodeCount}; cartouches=${m.cartoucheCount}; label texts=${m.labels.length}; app-flagged CROWDED cartouches=${m.crowdedCartouches}; distinct node fills=${m.fillCount}`)
    const stats = overlapStats(m.labels)
    data.mystvaleStats = stats
    note(`LABELS: total=${stats.total} clean=${stats.clean} overlappingPairs=${stats.overlappingPairs} labelsInOverlap=${stats.labelsInvolvedInOverlap} ellipsis=${stats.ellipsis} faded=${stats.faded} appCrowded=${m.crowdedCartouches}`)
    const names = m.labels.filter(l => l.visible && l.text && !/✦/.test(l.text)).map(l => l.text).slice(0, 40)
    note(`readable names sample: ${JSON.stringify(names)}`)
    note(`current-room plate: ${m.plate ? JSON.stringify(m.plate.text) : 'NONE FOUND'}`)
    if (!m.plate) partial('no gold ✦ plate label detected')
    else if (!/✦/.test(m.plate.text)) partial(`plate found but no ✦ glyph: "${m.plate.text}"`)
    else note('gold ✦ plate present and distinct')
    if (m.labels.length === 0) fail('NO label elements rendered on nodes')
    if (stats.total > 0 && stats.clean / stats.total < 0.4) partial(`only ${stats.clean}/${stats.total} labels are clean — looks crowded`)
  })

  // ---- 2: sidebar gone, full-width reflow ----
  await T('2-sidebar-removed', async ({ note, fail, partial }) => {
    const m = data.mystvale || await readMap(page)
    note(`hasSidebar(selector)=${m.hasSidebar}; numbered list items=${m.numberedItems.length}`)
    if (m.numberedItems.length >= 3) fail(`numbered LOCATIONS list STILL present (${m.numberedItems.length} items): ${JSON.stringify(m.numberedItems.slice(0, 5))}`)
    else note('no numbered LOCATIONS sidebar list: OK')
    // full-width reflow: canvas width should be a large fraction of modal width
    if (m.canvasBox && m.modalBox.w) {
      const frac = m.canvasBox.w / m.modalBox.w
      note(`canvas width / modal width = ${(frac * 100).toFixed(0)}%`)
      if (frac < 0.7) partial(`canvas only ${(frac * 100).toFixed(0)}% of modal width — may not be full-width`)
      else note('map fills most of modal width: OK (full-width reflow)')
    }
  })

  // ---- 3: legend + tints + here highlight ----
  await T('3-legend-tints-highlight', async ({ note, fail, partial }) => {
    const m = data.mystvale || await readMap(page)
    note(`legend present=${m.hasLegend}; items=${JSON.stringify(m.legendItems)}`)
    if (!m.hasLegend) partial('no .map-legend element found')
    else {
      const lt = (m.legendText || '') + ' ' + m.legendItems.join(' ')
      const hasMkt = /market/i.test(lt), hasMer = /merchant/i.test(lt), hasCraft = /craft/i.test(lt)
      note(`legend mentions Market=${hasMkt} Merchant=${hasMer} Crafting=${hasCraft}`)
      if (!(hasMkt || hasMer || hasCraft)) partial('legend present but no Market/Merchant/Crafting wording detected')
    }
    note(`distinct node fill colors (zone tint indicator)=${m.fillCount}: ${JSON.stringify(m.distinctNodeFills.slice(0, 6))}`)
    if (m.fillCount <= 1) partial('only one node fill color — zone tint / here-highlight may not be applied')
    else note('multiple node fill colors → tints/highlight applied: OK')
    note(`here-node highlight element present=${m.hasHereNode}`)
  })

  // ---- 4: switch zone tabs to densest reachable zone ----
  await T('4-dense-zone', async ({ note, fail, partial }) => {
    const m = data.mystvale || await readMap(page)
    const tabLocs = page.locator('.map-zone-btn')
    const n = await tabLocs.count()
    note(`zone tab count=${n}`)
    if (!n) { partial('no .map-zone-btn zone tabs found to switch'); return }
    // gather tab texts, but skip "All Zones" (index 0) for density-per-zone
    let bestIdx = -1, bestNodes = -1, bestName = ''
    const tries = Math.min(n, 10)
    const perZone = []
    for (let i = 0; i < tries; i++) {
      const tab = tabLocs.nth(i)
      const txt = (await tab.textContent().catch(() => '') || '').replace(/\s+/g, ' ').trim()
      await tab.click().catch(() => {})
      await page.waitForTimeout(950)
      const mm = await readMap(page)
      const isAll = /^All Zones/i.test(txt)
      perZone.push({ idx: i, name: txt, nodes: mm.nodeCount, labels: mm.labels.length, crowded: mm.crowdedCartouches })
      note(`zone[${i}] "${txt}" -> nodes=${mm.nodeCount} labels=${mm.labels.length} crowded=${mm.crowdedCartouches}`)
      if (!isAll && mm.nodeCount > bestNodes) { bestNodes = mm.nodeCount; bestIdx = i; bestName = txt }
    }
    data.perZone = perZone
    if (bestIdx < 0) { partial('could not measure any zone density'); return }
    // go to the densest single zone and screenshot
    await tabLocs.nth(bestIdx).click().catch(() => {})
    await page.waitForTimeout(1100)
    await snap(page, 'worldmap-2-dense')
    const dm = await readMap(page)
    data.dense = dm
    const stats = overlapStats(dm.labels)
    data.denseStats = stats
    note(`DENSEST single zone "${bestName}" nodes=${dm.nodeCount} appCrowded=${dm.crowdedCartouches}`)
    note(`DENSE LABELS: total=${stats.total} clean=${stats.clean} overlappingPairs=${stats.overlappingPairs} labelsInOverlap=${stats.labelsInvolvedInOverlap} ellipsis=${stats.ellipsis} faded=${stats.faded} appCrowded=${dm.crowdedCartouches}`)
    const names = dm.labels.filter(l => l.visible && l.text && !/✦/.test(l.text)).map(l => l.text).slice(0, 40)
    note(`dense readable names sample: ${JSON.stringify(names)}`)
    if (stats.total > 0 && stats.clean / stats.total < 0.4) partial(`only ${stats.clean}/${stats.total} dense labels clean — crowded at high density`)
  })

  // ---- 5: pan + zoom ----
  await T('5-pan-zoom', async ({ note, fail, partial }) => {
    const before = await readMap(page)
    const box = before.canvasBox
    if (!box || !box.w) { fail('no canvas box to interact with'); return }
    const cx = box.x + box.w / 2, cy = box.y + box.h / 2
    // PAN via drag
    note(`camera BEFORE pan: "${before.camTransform}"`)
    await page.mouse.move(cx, cy); await page.mouse.down()
    for (let s = 1; s <= 6; s++) { await page.mouse.move(cx + 18 * s, cy + 12 * s); await page.waitForTimeout(35) }
    await page.mouse.up(); await page.waitForTimeout(400)
    let after = await readMap(page)
    let panned = before.camTransform !== after.camTransform
    if (!panned) {
      // pointer-event fallback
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
    note(`camera AFTER pan:  "${after.camTransform}"`)
    data.panBefore = before.camTransform; data.panAfter = after.camTransform; data.panned = panned
    if (panned) note('camera transform CHANGED after drag → map PANS: OK')
    else fail('camera transform unchanged after drag — map did not pan')

    // ZOOM via wheel (zoom in). measure scale before/after.
    const scaleOf = (t) => { const m = t && t.match(/scale\(\s*([-\d.]+)/); return m ? parseFloat(m[1]) : null }
    const z0 = scaleOf(after.camTransform)
    await page.mouse.move(cx, cy)
    for (let i = 0; i < 5; i++) { await page.mouse.wheel(0, -240); await page.waitForTimeout(120) }
    await page.waitForTimeout(400)
    let zin = await readMap(page)
    let z1 = scaleOf(zin.camTransform)
    note(`zoom scale: before=${z0} afterWheelIn=${z1}`)
    data.zoomIn = { z0, z1, transform: zin.camTransform }
    // zoomed-in screenshot
    await snap(page, 'worldmap-3-zoomed')
    const zinStats = overlapStats(zin.labels)
    data.zoomedStats = zinStats
    note(`zoomed-in LABELS: total=${zinStats.total} clean=${zinStats.clean} overlappingPairs=${zinStats.overlappingPairs} ellipsis=${zinStats.ellipsis}`)
    if (z0 != null && z1 != null) {
      if (z1 > z0 + 0.01) note('wheel ZOOMED IN (scale increased): OK')
      else if (z1 < z0 - 0.01) partial('wheel scrolled the OPPOSITE way (scale decreased) — check wheel direction')
      else fail('scale did not change on wheel — zoom not wired')
    } else partial('could not read scale from camera transform — zoom inconclusive via transform')

    // ZOOM clamp: keep zooming in hard, ensure scale stops growing (clamps) and never inverts/negative
    for (let i = 0; i < 20; i++) { await page.mouse.wheel(0, -300); await page.waitForTimeout(30) }
    await page.waitForTimeout(300)
    const zmax = await readMap(page)
    const zMaxScale = scaleOf(zmax.camTransform)
    note(`after hard zoom-in: scale=${zMaxScale}`)
    data.zMaxScale = zMaxScale
    if (zMaxScale != null && zMaxScale <= 0) fail('zoom INVERTED (scale <= 0)')
    else if (zMaxScale != null && z1 != null && zMaxScale > z1 * 50) partial(`scale grew very large (${zMaxScale}) — clamp may be loose`)
    else note('zoom appears clamped (no runaway/inversion): OK')
    // zoom back out hard, ensure it also clamps and stays positive
    for (let i = 0; i < 30; i++) { await page.mouse.wheel(0, 300); await page.waitForTimeout(25) }
    await page.waitForTimeout(300)
    const zout = await readMap(page)
    const zOutScale = scaleOf(zout.camTransform)
    note(`after hard zoom-out: scale=${zOutScale}`)
    if (zOutScale != null && zOutScale <= 0) fail('zoom-out INVERTED (scale <= 0)')
  })

  // ---- 6: console errors ----
  await T('6-console-errors', async ({ note, fail }) => {
    const uniq = [...new Set(consoleErrors)]
    if (!uniq.length) note('no pageerror / console.error captured: OK')
    else { uniq.slice(0, 20).forEach(e => note(e)); fail(`${uniq.length} console/page error(s) captured`) }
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
  if (data.mystvaleStats) log(`Mystvale labels: ${JSON.stringify(data.mystvaleStats)}`)
  if (data.denseStats) log(`Dense labels: ${JSON.stringify(data.denseStats)}`)
  if (data.zoomedStats) log(`Zoomed labels: ${JSON.stringify(data.zoomedStats)}`)
  if (data.perZone) log(`Per-zone density: ${JSON.stringify(data.perZone)}`)
  log(`pan: ${data.panned ? 'YES' : 'NO'} (${data.panBefore} -> ${data.panAfter})`)
  if (data.zoomIn) log(`zoom in: z0=${data.zoomIn.z0} z1=${data.zoomIn.z1}; zMax=${data.zMaxScale}`)
  log('\n========== CONSOLE ERRORS ==========')
  if (!consoleErrors.length) log('(none)')
  else [...new Set(consoleErrors)].slice(0, 40).forEach((e) => log('  ' + e))
  log('\n========== SCREENSHOTS ==========')
  shots.forEach((s) => log('  ' + s))
  process.exit(results.some((r) => r.verdict === 'FAIL') ? 1 : 0)
}

main().catch((e) => { console.error('FATAL', e); process.exit(2) })
