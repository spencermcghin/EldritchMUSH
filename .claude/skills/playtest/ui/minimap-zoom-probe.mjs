/**
 * minimap-zoom-probe.mjs — focused probe: re-screenshot the actual minimap
 * region (right rail) and determine whether the view is ZOOMED IN by measuring
 * the camera scale and how many room nodes actually fall inside the visible
 * canvas frame (vs. the 19 total nodes in the SVG).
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

const log = (s) => console.log(s)
async function send(page, cmd, settle = 700) {
  const input = page.locator('.cmd-input').first()
  await input.click(); await input.fill(cmd); await input.press('Enter')
  await page.waitForTimeout(settle)
}

async function main() {
  const browser = await chromium.launch({ headless: true })
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 }, storageState: AUTH, httpCredentials: HTTP_CREDS })
  const page = await ctx.newPage()
  await page.goto(PLAY, { waitUntil: 'domcontentloaded' })
  const playBtn = page.locator('a[href$="/play"], a:has-text("Play now"), button:has-text("Play now")').first()
  if (await playBtn.count().catch(() => 0)) {
    const sb = await page.locator('.cmd-sidebar, .charsel-screen').first().count().catch(() => 0)
    if (!sb) { await playBtn.click().catch(() => {}); await page.waitForTimeout(1000) }
  }
  const winner = await Promise.race([
    page.locator('.cmd-sidebar').first().waitFor({ state: 'visible', timeout: 30000 }).then(() => 'game').catch(() => null),
    page.locator('.charsel-screen').first().waitFor({ state: 'visible', timeout: 30000 }).then(() => 'charsel').catch(() => null),
  ])
  if (winner === 'charsel') {
    await page.locator('.status-label.connected').first().waitFor({ state: 'visible', timeout: 15000 }).catch(() => {})
    await page.waitForTimeout(500)
    const card = page.locator('.charsel-screen .charsel-card', { hasText: CHAR }).first()
    await card.click(); await page.waitForSelector('.cmd-sidebar', { timeout: 15000 })
  }
  await page.waitForTimeout(2000)
  await send(page, '__map_ui__', 800)
  await send(page, '__room_meta__', 1200)
  await page.waitForTimeout(1200)

  // Screenshot ONLY the minimap element
  await fs.mkdir(SHOT_DIR, { recursive: true })
  const mmLoc = page.locator('.minimap').first()
  await mmLoc.screenshot({ path: path.join(SHOT_DIR, 'minimap-drag-1.png') })
  log('  [SHOT] minimap-drag-1.png (minimap-only crop)')

  // Measure camera scale + how many nodes fall inside the visible canvas rect
  const probe = await page.evaluate(() => {
    const mm = document.querySelector('.minimap')
    const cv = mm.querySelector('.minimap-canvas')
    const cam = mm.querySelector('g.minimap-camera') || mm.querySelector('.minimap-camera')
    const camT = cam ? cam.getAttribute('transform') : null
    const scaleM = camT && camT.match(/scale\(\s*([-\d.]+)/)
    const svg = mm.querySelector('svg')
    const viewBox = svg ? svg.getAttribute('viewBox') : null
    const cb = cv.getBoundingClientRect()
    const nodes = [...mm.querySelectorAll('.minimap-node')]
    let inFrame = 0
    const sample = []
    for (const n of nodes) {
      const b = n.getBoundingClientRect()
      const cx = b.x + b.width / 2, cy = b.y + b.height / 2
      const inside = cx >= cb.x && cx <= cb.x + cb.width && cy >= cb.y && cy <= cb.y + cb.height
      if (inside) inFrame++
      if (sample.length < 30) sample.push({ inside, cx: Math.round(cx - cb.x), cy: Math.round(cy - cb.y) })
    }
    // node screen-radius gives a sense of zoom (bigger r = more zoomed)
    const firstNode = nodes[0]
    const nb = firstNode ? firstNode.getBoundingClientRect() : null
    return {
      totalNodes: nodes.length, inFrameNodes: inFrame, camTransform: camT,
      scale: scaleM ? parseFloat(scaleM[1]) : null, viewBox,
      canvas: { w: Math.round(cb.width), h: Math.round(cb.height) },
      nodeScreenRadius: nb ? Math.round(nb.width) : null,
    }
  })
  log('PROBE: ' + JSON.stringify(probe, null, 2))
  await browser.close()
}
main().catch(e => { console.error('FATAL', e); process.exit(2) })
