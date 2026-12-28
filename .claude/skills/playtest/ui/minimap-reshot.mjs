/**
 * minimap-reshot.mjs — recapture drag-2 (after pan), drag-3 (world map modal),
 * drag-4 (after move) with CORRECT minimap/modal crops. The main verify run
 * accidentally cropped the left command sidebar for 2 & 4.
 */
import { chromium } from 'playwright'
import path from 'node:path'
import fs from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const SHOT_DIR = path.join(__dirname, 'screenshots')
const AUTH = path.join(__dirname, 'auth-uat.json')
const PLAY = 'https://uat.eldritchmush.com/play'
const CHAR = 'Spencer'
const HTTP_CREDS = { username: 'eldritch', password: 'VJ4ZxTRN_YLm' }

async function send(page, cmd, settle = 700) {
  const input = page.locator('.cmd-input').first()
  await input.click(); await input.fill(cmd); await input.press('Enter')
  await page.waitForTimeout(settle)
}
async function shot(loc, name) { await loc.screenshot({ path: path.join(SHOT_DIR, name) }); console.log('  [SHOT] ' + name) }

async function main() {
  await fs.mkdir(SHOT_DIR, { recursive: true })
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
    await page.locator('.charsel-screen .charsel-card', { hasText: CHAR }).first().click()
    await page.waitForSelector('.cmd-sidebar', { timeout: 15000 })
  }
  await page.waitForTimeout(2000)
  await send(page, '__map_ui__', 800)
  await send(page, '__room_meta__', 1200)
  await page.waitForTimeout(1200)

  const mm = page.locator('.minimap').first()
  const box = await mm.boundingBox()
  const cx = box.x + box.width / 2, cy = box.y + box.height * 0.55

  // --- drag-2: pan, then crop minimap ---
  await page.mouse.move(cx, cy); await page.mouse.down()
  for (let s = 1; s <= 6; s++) { await page.mouse.move(cx + 10 * s, cy + 7 * s); await page.waitForTimeout(40) }
  await page.mouse.up(); await page.waitForTimeout(500)
  await shot(mm, 'minimap-drag-2.png')

  // --- drag-3: open via header, crop the modal ---
  const hdr = page.locator('.minimap-header button').first()
  if (await hdr.count()) await hdr.click(); else await page.locator('.minimap-header').first().click()
  const modal = page.locator('.world-map-modal').first()
  await modal.waitFor({ state: 'visible', timeout: 8000 })
  await page.waitForTimeout(1000)
  await shot(modal, 'minimap-drag-3.png')
  const close = page.locator('.world-map-close').first()
  if (await close.count()) await close.click(); else await page.keyboard.press('Escape')
  await page.waitForTimeout(600)

  // --- drag-4: move north (or first exit), crop minimap re-centered ---
  // pan away first to prove the reset
  const b2 = await mm.boundingBox(); const c2x = b2.x + b2.width / 2, c2y = b2.y + b2.height * 0.55
  await page.mouse.move(c2x, c2y); await page.mouse.down()
  for (let s = 1; s <= 6; s++) { await page.mouse.move(c2x - 12 * s, c2y - 8 * s); await page.waitForTimeout(40) }
  await page.mouse.up(); await page.waitForTimeout(400)
  await send(page, 'north', 2400)
  await page.waitForTimeout(1500)
  await send(page, '__room_meta__', 1200)
  await page.waitForTimeout(1200)
  await shot(mm, 'minimap-drag-4.png')

  // cleanup
  await send(page, '@tel Mystvale Square', 1800)
  await browser.close()
  console.log('done')
}
main().catch(e => { console.error('FATAL', e); process.exit(2) })
