import { chromium } from 'playwright'
import path from 'node:path'
import fs from 'node:fs/promises'
const dir = path.dirname(new URL(import.meta.url).pathname)
const SHOT = path.join(dir, 'screenshots')
const AUTH = path.join(dir, 'auth-uat.json')
const HTTP_CREDS = { username: 'eldritch', password: 'VJ4ZxTRN_YLm' }
const frames = []; const consoleErrors=[]; const shots=[]
const SHIM = "import sys as _ss; _ss.stdout.flush=(lambda *a:None); _ss.stderr.flush=(lambda *a:None); "
const clean=(s)=> (s||'').replace(/<[^>]+>/g,' ').replace(/\s+/g,' ').trim()
async function send(page,cmd,settle=1600){ if(cmd.startsWith('@py ')) cmd='@py '+SHIM+cmd.slice(4); const inp=page.locator('.cmd-input').first(); await inp.click(); await inp.fill(cmd); await inp.press('Enter'); await page.waitForTimeout(settle) }
async function waitFor(page,idx,re,ms=10000){ const dl=Date.now()+ms; while(Date.now()<dl){ for(let i=idx;i<frames.length;i++){ if(re.test(frames[i])) return frames[i] } await page.waitForTimeout(200) } return null }
async function snap(page,name,loc=null){ await fs.mkdir(SHOT,{recursive:true}); const p=path.join(SHOT,`minimap-${name}.png`); if(loc) await loc.screenshot({path:p}).catch(()=>page.screenshot({path:p})); else await page.screenshot({path:p}); shots.push(p); console.log('  [SHOT] '+p); return p }
async function readMM(page){ return page.evaluate(()=>{ const mm=document.querySelector('.minimap'); if(!mm) return {present:false}; const label=mm.querySelector('.minimap-label')?.textContent?.trim()||null; const here=mm.querySelector('g.minimap-here'); let marker=null; if(here){ const m=(here.getAttribute('transform')||'').match(/translate\(([-\d.]+)\s+([-\d.]+)\)/); if(m) marker={x:+m[1],y:+m[2]} } return {present:true,label,marker,nodeCount:mm.querySelectorAll('circle.minimap-node').length,edgeCount:mm.querySelectorAll('line.minimap-edge').length,xVisible:!!mm.querySelector('.minimap-x')} }) }
async function room(page){ const i=frames.length; await send(page,`@py print('RMK'+me.location.key)`,1200); const h=await waitFor(page,i,/RMK/,6000); return h? clean(h).replace(/.*RMK/,'').trim():'?' }
const browser = await chromium.launch({ headless: true })
const ctx = await browser.newContext({ viewport:{width:1400,height:900}, storageState: AUTH, httpCredentials: HTTP_CREDS })
const page = await ctx.newPage()
page.on('pageerror', e=>consoleErrors.push('pageerror: '+e.message))
page.on('console', m=>{ if(m.type()==='error') consoleErrors.push('console.error: '+m.text()) })
page.on('websocket', ws=>ws.on('framereceived', d=>{ const raw=typeof d.payload==='string'?d.payload:''; try{const j=JSON.parse(raw); frames.push(Array.isArray(j)&&j[0]==='text'?String(j[1]):raw)}catch{frames.push(raw)} }))
await page.goto('https://uat.eldritchmush.com/play', { waitUntil:'domcontentloaded' })
const w = await Promise.race([ page.locator('.cmd-sidebar').first().waitFor({state:'visible',timeout:30000}).then(()=>'g').catch(()=>null), page.locator('.charsel-screen').first().waitFor({state:'visible',timeout:30000}).then(()=>'c').catch(()=>null) ])
if(w==='c'){ await page.locator('.status-label.connected').first().waitFor({state:'visible',timeout:15000}).catch(()=>{}); await page.waitForTimeout(500); await page.locator('.charsel-screen .charsel-card',{hasText:'Spencer'}).first().click(); await page.waitForSelector('.cmd-sidebar',{timeout:15000}) }
await page.waitForTimeout(2500)
await send(page,'@tel Mystvale Square',1800); await send(page,'__map_ui__',800); await send(page,'__room_meta__',1200); await page.waitForTimeout(800)
const start = await readMM(page); console.log(`START room="${await room(page)}" zone="${start.label}" marker=${JSON.stringify(start.marker)} nodes=${start.nodeCount}`)
// Route to a different zone: south -> south (Old Road South = The Annwyn)
const route = ['south','south','south']
let crossed=false, prevLabel=start.label
for(const step of route){
  await send(page, step, 2400); await send(page,'__room_meta__',900); await page.waitForTimeout(800)
  const mm = await readMM(page); const r = await room(page)
  console.log(`  '${step}' -> room="${r}" minimapZone="${mm.label}" marker=${JSON.stringify(mm.marker)} nodes=${mm.nodeCount}`)
  if(mm.label && mm.label!==prevLabel && !/Locating|mapping/i.test(mm.label)){
    crossed=true
    await snap(page,'zone-change', page.locator('.minimap').first())
    console.log(`  >>> ZONE RE-LABELED: "${prevLabel}" -> "${mm.label}" (nodes ${start.nodeCount} -> ${mm.nodeCount})`)
    // one more step to confirm marker still tracks in the new zone
    await send(page, 'south', 2400).catch(()=>{}); await send(page,'__room_meta__',900); await page.waitForTimeout(700)
    const mm2 = await readMM(page); const r2 = await room(page)
    console.log(`  (in new zone) -> room="${r2}" zone="${mm2.label}" marker=${JSON.stringify(mm2.marker)}`)
    break
  }
  prevLabel = mm.label
}
console.log(crossed ? '\nRESULT: PASS zone re-label confirmed' : '\nRESULT: did not re-label (route may differ)')
await send(page,'@tel Mystvale Square',1800)
console.log('parked at: ' + await room(page))
const fin = await readMM(page); console.log('final minimap zone: '+fin.label)
console.log('\nconsole errors: '+(consoleErrors.length?JSON.stringify([...new Set(consoleErrors)].slice(0,20)):'(none)'))
console.log('shots: '+JSON.stringify(shots))
await browser.close()
