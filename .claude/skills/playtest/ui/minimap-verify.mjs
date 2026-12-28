/**
 * minimap-verify.mjs — UAT live verify of the new in-game MINIMAP.
 * Minimap pinned to top of right rail (.minimap), zone label (.minimap-label),
 * gold X marker (g.minimap-here, transform=translate). X tracks movement via
 * room_meta OOB -> oobState.currentRoomId. Click opens .world-map-modal.
 * Old "✦ World Map" button should be GONE from the rail.
 *
 * Run: node minimap-verify.mjs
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
  const p = path.join(SHOT_DIR, `minimap-${name}.png`)
  if (locator) await locator.screenshot({ path: p }).catch(async () => { await page.screenshot({ path: p }) })
  else await page.screenshot({ path: p })
  shots.push(p)
  log(`  [SHOT] ${p}`)
  return p
}

// Read minimap state from the DOM: zone label + marker translate coords.
async function readMinimap(page) {
  return page.evaluate(() => {
    const mm = document.querySelector('.minimap')
    if (!mm) return { present: false }
    const label = mm.querySelector('.minimap-label')?.textContent?.trim() || null
    const here = mm.querySelector('g.minimap-here')
    let marker = null, xVisible = false
    if (here) {
      const tr = here.getAttribute('transform') || ''
      const m = tr.match(/translate\(([-\d.]+)\s+([-\d.]+)\)/)
      if (m) marker = { x: parseFloat(m[1]), y: parseFloat(m[2]) }
      const style = getComputedStyle(here)
      xVisible = !!here.querySelector('.minimap-x') && style.display !== 'none' && style.visibility !== 'hidden'
    }
    const nodeCount = mm.querySelectorAll('circle.minimap-node').length
    const edgeCount = mm.querySelectorAll('line.minimap-edge').length
    const rect = mm.getBoundingClientRect()
    // marker in-frame check vs canvas viewBox 100x78
    let inFrame = null
    if (marker) inFrame = marker.x >= 0 && marker.x <= 100 && marker.y >= 0 && marker.y <= 78
    return { present: true, label, marker, xVisible, nodeCount, edgeCount, inFrame,
             box: { w: Math.round(rect.width), h: Math.round(rect.height) } }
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
  // Maybe a landing page; try clicking Play now if present
  const playBtn = page.locator('a:has-text("Play now"), button:has-text("Play now"), a[href$="/play"]').first()
  if (await playBtn.count().catch(() => 0)) {
    const sb = await page.locator('.cmd-sidebar, .charsel-screen').first().count().catch(() => 0)
    if (!sb) { await playBtn.click().catch(() => {}); await page.waitForTimeout(1000) }
  }

  const winner = await Promise.race([
    page.locator('.cmd-sidebar').first().waitFor({ state: 'visible', timeout: 30000 }).then(() => 'game').catch(() => null),
    page.locator('.charsel-screen').first().waitFor({ state: 'visible', timeout: 30000 }).then(() => 'charsel').catch(() => null),
  ])
  if (!winner) { log('FATAL: login/play UI did not render.'); await snap(page, 'fatal-no-ui'); await browser.close(); process.exit(2) }
  log(`  reached: ${winner}`)
  if (winner === 'charsel') {
    await page.locator('.status-label.connected').first().waitFor({ state: 'visible', timeout: 15000 }).catch(() => {})
    await page.waitForTimeout(500)
    const card = page.locator('.charsel-screen .charsel-card', { hasText: CHAR }).first()
    if (!(await card.count())) { log(`FATAL: no character card '${CHAR}'`); await snap(page, 'fatal-no-char'); await browser.close(); process.exit(2) }
    await card.click()
    await page.waitForSelector('.cmd-sidebar', { timeout: 15000 })
  }
  await page.waitForTimeout(2000)
  // make sure map data + room_meta have a chance to land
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
    try { await fn({ note, fail, partial }) }
    catch (e) { r.verdict = 'FAIL'; note(`EXCEPTION: ${e.message}`) }
  }

  const data = {}

  // ---- STEP 2: initial minimap ----
  await T('initial-render', async ({ note, fail, partial }) => {
    await snap(page, 'initial')
    const rail = page.locator('.character-status, .char-status, [class*="CharacterStatus"], .minimap').first()
    // Crop the right rail: minimap's parent column
    const railCrop = page.locator('.minimap').first()
    if (await railCrop.count()) {
      // screenshot a bit larger area: the minimap's nearest sized ancestor
      await snap(page, 'initial-rail', page.locator('.minimap').first())
    }
    const mm = await readMinimap(page)
    data.initial = mm
    if (!mm.present) { fail('NO .minimap element in the right rail: ' + clean(lastFrames(4)).slice(0, 200)); return }
    note(`minimap present; zone label="${mm.label}"; nodes=${mm.nodeCount}, edges=${mm.edgeCount}; box=${mm.box.w}x${mm.box.h}`)
    if (!mm.label || /Locating|mapping/i.test(mm.label)) partial(`zone label not resolved yet ("${mm.label}")`)
    else note(`zone label resolved: "${mm.label}"`)
    if (!mm.xVisible || !mm.marker) fail(`gold X marker NOT visible (xVisible=${mm.xVisible}, marker=${JSON.stringify(mm.marker)})`)
    else note(`gold X visible at viewBox coords (${mm.marker.x.toFixed(1)}, ${mm.marker.y.toFixed(1)}); inFrame=${mm.inFrame}`)
    if (mm.marker && mm.inFrame === false) fail('X marker is OFF-FRAME (outside 100x78 viewBox)')
    if (mm.box.w > 240) partial(`right rail wider than expected (${mm.box.w}px)`)
  })

  // helper: read room+exits via a single-frame JSON echo (print args land in
  // separate WS frames, so we must use one compact json.dumps string).
  const readRoom = async () => {
    const i = frames.length
    await send(page, `@py import json; print('RMJSON'+json.dumps({'room': me.location.key, 'db': me.location.dbref, 'exits': [e.key for e in me.location.exits]}))`)
    const h = await waitFor(page, i, /RMJSON\{/, 8000)
    if (!h) return null
    const m = clean(h.text).match(/RMJSON(\{.*\})/)
    if (!m) return null
    try { return JSON.parse(m[1]) } catch { return null }
  }

  // ---- STEP 3-5: walk and confirm marker tracks ----
  await T('marker-tracks-movement', async ({ note, fail, partial }) => {
    const start = await readRoom()
    if (!start) { fail('could not read exits/room JSON'); return }
    note(`room="${start.room}" exits=${JSON.stringify(start.exits)}`)
    const exits = start.exits || []
    if (!exits.length) { fail('no exits from current room — cannot test movement'); return }
    data.startRoom = start.room

    const before = await readMinimap(page)
    const trail = [{ room: data.startRoom, label: before.label, marker: before.marker }]
    note(`START room="${data.startRoom}" label="${before.label}" marker=${JSON.stringify(before.marker)}`)

    // Move through up to 4 exits, watching the marker / label change.
    // Prefer the 'north' route out of Mystvale Square toward Manor Row /
    // the north gate so we can try to cross a zone boundary.
    let moved = 0, markerChanged = false, zoneChanged = false, lastLabel = before.label, lastMarker = before.marker
    let visited = new Set([data.startRoom])
    const preferOrder = ['north', 'northgate', 'out', 'gate', 'manor row', 'south']
    for (let step = 0; step < 4; step++) {
      const cur = await readRoom()
      const opts = (cur && cur.exits) || []
      if (!opts.length) { note(`no exits at step ${step}, stopping`); break }
      // pick a preferred exit leading somewhere new; else first unvisited; else first
      let exitKey = preferOrder.find(p => opts.some(o => o.toLowerCase() === p))
      if (exitKey) exitKey = opts.find(o => o.toLowerCase() === exitKey)
      if (!exitKey) exitKey = opts[0]
      const j = frames.length
      await send(page, exitKey, 2400)
      await page.waitForTimeout(800)
      // App fires __room_meta__ on move; force once more for determinism
      await send(page, '__room_meta__', 1000)
      await page.waitForTimeout(800)
      const mm = await readMinimap(page)
      const now = await readRoom()
      const nowRoom = now ? now.room : '?'
      visited.add(nowRoom)
      moved++
      trail.push({ room: nowRoom, label: mm.label, marker: mm.marker })
      const dxOk = mm.marker && lastMarker && (Math.abs(mm.marker.x - lastMarker.x) > 0.5 || Math.abs(mm.marker.y - lastMarker.y) > 0.5)
      const labelChanged = mm.label !== lastLabel
      note(`step ${step + 1}: moved '${exitKey}' -> room="${nowRoom}" label="${mm.label}" marker=${JSON.stringify(mm.marker)} | markerMoved=${dxOk} labelChanged=${labelChanged} inFrame=${mm.inFrame}`)
      if (mm.marker && mm.inFrame === false) fail(`X off-frame after move (${JSON.stringify(mm.marker)})`)
      if (dxOk) markerChanged = true
      if (labelChanged && mm.label && !/Locating|mapping/i.test(mm.label)) {
        zoneChanged = true
        await snap(page, 'zone-change', page.locator('.minimap').first())
        note(`ZONE re-labeled: "${lastLabel}" -> "${mm.label}"`)
      }
      lastLabel = mm.label; lastMarker = mm.marker
      if (step === 0) await snap(page, 'moved', page.locator('.minimap').first())
    }
    data.trail = trail
    data.zoneChanged = zoneChanged
    if (moved === 0) { fail('could not move at all'); return }
    note(`TRAIL: ` + trail.map(t => `${t.room}[${t.label}](${t.marker ? t.marker.x.toFixed(0) + ',' + t.marker.y.toFixed(0) : '-'})`).join(' -> '))
    if (markerChanged) note('X marker position visibly CHANGED on walk: OK')
    else fail('X marker did NOT move across any of the steps — marker is not tracking movement')
    if (zoneChanged) note('crossed a zone boundary and minimap RE-LABELED: OK')
    else partial('did not cross a zone boundary (stayed in one zone) — zone re-layout not exercised this run')
  })

  // ---- STEP 6: click opens full world map ----
  await T('click-opens-worldmap', async ({ note, fail }) => {
    const mm = page.locator('.minimap').first()
    if (!(await mm.count())) { fail('no minimap to click'); return }
    await mm.click()
    const modal = await page.locator('.world-map-modal').first().waitFor({ state: 'visible', timeout: 8000 }).then(() => true).catch(() => false)
    if (!modal) { fail('.world-map-modal did NOT open on minimap click'); await snap(page, 'click-failed'); return }
    await page.waitForTimeout(1000)
    await snap(page, 'click-opens-map')
    const title = await page.locator('.world-map-title').first().textContent().catch(() => '')
    note(`world map modal opened; title="${(title || '').trim()}"`)
    // close
    const close = page.locator('.world-map-close').first()
    if (await close.count()) await close.click()
    else await page.keyboard.press('Escape')
    await page.waitForTimeout(600)
    const stillOpen = await page.locator('.world-map-modal').first().isVisible().catch(() => false)
    if (stillOpen) note('WARN: modal still visible after close attempt')
    else note('modal closed: OK')
  })

  // ---- STEP 7: old World Map button gone ----
  await T('old-button-removed', async ({ note, fail }) => {
    const found = await page.evaluate(() => {
      // search rail action buttons for "World Map" text (the old ✦ World Map button)
      const btns = [...document.querySelectorAll('button, .status-action, [role="button"]')]
        .filter(b => !b.closest('.minimap') && !b.closest('.world-map-modal'))
        .map(b => (b.textContent || '').trim())
        .filter(Boolean)
      const worldMapBtns = btns.filter(t => /world map/i.test(t) && t.length < 30)
      return { worldMapBtns, sample: btns.slice(0, 40) }
    })
    note(`rail action buttons (sample): ${JSON.stringify(found.sample.slice(0, 24))}`)
    if (found.worldMapBtns.length) fail(`old "World Map" button STILL present: ${JSON.stringify(found.worldMapBtns)}`)
    else note('no "✦ World Map" action button in rail: OK (minimap replaces it)')
  })

  // ---- STEP 9: cleanup ----
  await T('cleanup', async ({ note }) => {
    await send(page, '@tel Mystvale Square', 1800)
    let i = frames.length
    await send(page, `@py print('MARK_CLEAN', me.location.key)`)
    const c = await waitFor(page, i, 'MARK_CLEAN', 6000)
    note('parked at: ' + clean(c ? c.text : 'no echo').replace(/.*MARK_CLEAN/, '').slice(0, 80))
    await snap(page, 'cleanup-final')
  })

  await browser.close()

  log('\n\n========== VERDICTS ==========')
  for (const r of results) log(`${r.verdict.padEnd(8)} ${r.test}`)
  log('\n========== TRAIL ==========')
  if (data.trail) data.trail.forEach(t => log(`  ${t.room} | zone=${t.label} | marker=${t.marker ? `${t.marker.x.toFixed(1)},${t.marker.y.toFixed(1)}` : '-'}`))
  log('\n========== CONSOLE ERRORS ==========')
  if (!consoleErrors.length) log('(none)')
  else [...new Set(consoleErrors)].slice(0, 40).forEach((e) => log('  ' + e))
  log('\n========== SCREENSHOTS ==========')
  shots.forEach((s) => log('  ' + s))
  process.exit(results.some((r) => r.verdict === 'FAIL') ? 1 : 0)
}

main().catch((e) => { console.error('FATAL', e); process.exit(2) })
