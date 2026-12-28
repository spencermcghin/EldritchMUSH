/**
 * telegraph-quest-4.mjs — diagnose why `quest` (no args) doesn't pop the
 * journal modal on UAT: session protocol_key + raw frame dump after `quest`.
 */
import { chromium } from 'playwright'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const AUTH = path.join(__dirname, 'auth-uat.json')
const URL = 'https://uat.eldritchmush.com'

const frames = []
function stripEcho(f) { return f.split(/\n|<br\s*\/?>/i).filter(l => !/(&gt;|>){3}/.test(l)).join('\n') }

async function main() {
  const browser = await chromium.launch({ headless: true })
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 }, storageState: AUTH })
  const page = await ctx.newPage()
  page.on('websocket', (ws) => {
    ws.on('framereceived', (d) => frames.push(typeof d.payload === 'string' ? d.payload : ''))
  })
  await page.goto(URL, { waitUntil: 'domcontentloaded' })
  const winner = await Promise.race([
    page.locator('.cmd-sidebar').first().waitFor({ state: 'visible', timeout: 25000 }).then(() => 'game').catch(() => null),
    page.locator('.charsel-screen').first().waitFor({ state: 'visible', timeout: 25000 }).then(() => 'charsel').catch(() => null),
  ])
  if (winner === 'charsel') {
    await page.waitForTimeout(800)
    await page.locator('.charsel-screen .charsel-card', { hasText: 'Spencer' }).first().click()
    await page.waitForSelector('.cmd-sidebar', { timeout: 15000 })
  }
  await page.waitForTimeout(1200)

  const send = async (cmd, settle = 1200) => {
    const input = page.locator('.cmd-input').first()
    await input.click(); await input.fill(cmd); await input.press('Enter')
    await page.waitForTimeout(settle)
  }

  await send(`@py import sys as _ss; _ss.stdout.flush = (lambda *a: None); print('MARK_PK ' + str([getattr(s, 'protocol_key', '?') for s in me.sessions.all()]))`)
  await page.waitForTimeout(1500)
  console.log('--- protocol keys ---')
  for (const f of frames.slice(-8)) { const b = stripEcho(f); if (b.includes('MARK_PK')) console.log(b) }

  const i = frames.length
  await send('quest', 2500)
  console.log('--- raw frames after `quest` (' + (frames.length - i) + ') ---')
  frames.slice(i).forEach((f, k) => console.log(`[${k}] ` + f.slice(0, 500)))
  const modal = await page.locator('.qj-modal').count()
  console.log('modal count:', modal)
  await browser.close()
}

main().catch((e) => { console.error('FATAL', e); process.exit(2) })
