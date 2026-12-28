/* Full-feature UAT sweep driving the live game as Spencer (non-destructive). */
const { chromium } = require('playwright');
const fs = require('fs');
const OUT = '/tmp/sweep';
fs.mkdirSync(OUT, { recursive: true });
const results = [];
const ok = (n, d = '') => { results.push(`PASS ${n} ${d}`); console.log('PASS', n, d); };
const bad = (n, d = '') => { results.push(`FAIL ${n} ${d}`); console.log('FAIL', n, d); };
const skip = (n, d = '') => { results.push(`SKIP ${n} ${d}`); console.log('SKIP', n, d); };

(async () => {
  const b = await chromium.launch();
  const ctx = await b.newContext({ storageState: __dirname + '/auth-uat.json', viewport: { width: 1440, height: 1000 } });
  const p = await ctx.newPage();
  const jsErrors = [];
  p.on('pageerror', e => jsErrors.push(String(e).slice(0, 140)));
  const snap = (n) => p.screenshot({ path: `${OUT}/${n}.png` });
  const type = async (cmd, wait = 2200) => {
    await p.fill('.cmd-input', cmd);
    await p.press('.cmd-input', 'Enter');
    await p.waitForTimeout(wait);
  };
  const logCount = () => p.$$eval('.game-output .msg', els => els.length).catch(() => 0);
  const lastLog = () => p.$$eval('.game-output .msg', els => els.length ? els[els.length - 1].textContent.trim().slice(0, 110) : '').catch(() => '');

  // 1. login + puppet (+ ic safety to reclaim the puppet)
  try {
    await p.goto('https://uat.eldritchmush.com/', { waitUntil: 'networkidle' });
    await p.waitForTimeout(3500);
    const play = await p.$('button:has-text("PLAY")');
    if (play) { await play.click(); }
    await p.waitForSelector('.cmd-input', { timeout: 20000 });
    await p.waitForTimeout(3000);
    await type('ic', 3000);
    ok('login+puppet', await lastLog());
  } catch (e) { bad('login+puppet', e.message.slice(0, 80)); await snap('01-fail'); await b.close(); console.log(results.join('\n')); return; }
  await snap('01-main');

  // 2. chronicle: collapsed by default, toggle expands
  try {
    const collapsed = await p.$('.game-output-wrap.collapsed');
    const h1 = await p.$eval('.game-output-wrap', el => el.offsetHeight);
    await p.click('.game-output-toggle');
    await p.waitForTimeout(600);
    const h2 = await p.$eval('.game-output-wrap', el => el.offsetHeight);
    await snap('02-chronicle-expanded');
    await p.click('.game-output-toggle');
    await p.waitForTimeout(400);
    (collapsed && h2 > h1) ? ok('chronicle toggle', `${h1}px -> ${h2}px`) : bad('chronicle toggle', `collapsed=${!!collapsed} ${h1}->${h2}`);
  } catch (e) { bad('chronicle toggle', e.message.slice(0, 80)); }

  // 3. say echo
  try {
    const before = await logCount();
    await type('say testing the chronicle ticker');
    const after = await logCount();
    (after > before) ? ok('say echo', await lastLog()) : bad('say echo', `${before}->${after}`);
  } catch (e) { bad('say echo', e.message.slice(0, 80)); }

  // 4. exit-button movement (there and back)
  try {
    const roomBefore = await p.$eval('.room-name', el => el.textContent.trim());
    await p.click('.room-exit-btn');
    await p.waitForTimeout(3500);
    const roomAfter = await p.$eval('.room-name', el => el.textContent.trim());
    await snap('03-moved');
    if (roomAfter && roomAfter !== roomBefore) {
      ok('exit-button move', `"${roomBefore}" -> "${roomAfter}"`);
      const exits = await p.$$eval('.room-exit-btn', els => els.map(e => e.textContent.trim()));
      const backIdx = exits.findIndex(t => t.toLowerCase().includes(roomBefore.toLowerCase().slice(0, 12)));
      if (backIdx >= 0) {
        const btns = await p.$$('.room-exit-btn');
        await btns[backIdx].click();
        await p.waitForTimeout(3500);
        const back = await p.$eval('.room-name', el => el.textContent.trim());
        (back === roomBefore) ? ok('exit-button return') : skip('exit-button return', `landed "${back}"`);
      } else { skip('exit-button return', 'no obvious back-exit'); }
    } else { bad('exit-button move', `still "${roomAfter}"`); }
  } catch (e) { bad('exit-button move', e.message.slice(0, 80)); }

  // 5. NPC click -> inspect description (unclipped, IC)
  let npcName = '';
  try {
    npcName = await p.$eval('.room-entity-btn.character .entity-name', el => el.textContent.trim());
    await p.click('.room-entity-btn.character');
    await p.waitForTimeout(6000);
    const desc = await p.$eval('.detail-description', el => el.textContent.trim()).catch(() => '');
    const descH = await p.$eval('.detail-description', el => el.offsetHeight).catch(() => 0);
    const looksOoc = /charcreate|websocket|Connected session/i.test(desc);
    (desc.length > 40 && !looksOoc && descH > 80)
      ? ok('npc inspect', `${npcName}: ${desc.length} chars, desc box ${descH}px`)
      : bad('npc inspect', looksOoc ? 'OOC junk' : `len=${desc.length} h=${descH}`);
    await snap('04-npc-inspect');
  } catch (e) { bad('npc inspect', e.message.slice(0, 80)); }

  // 6. ask the NPC (LLM round-trip + dialogue panel)
  try {
    await type(`ask ${npcName} = what news from the mists`, 1500);
    await p.waitForSelector('.npc-dialogue-name', { timeout: 35000 });
    await p.waitForTimeout(9000);
    const reply = await p.evaluate(() => {
      const els = document.querySelectorAll('[class*="npc-dialogue"]');
      let best = '';
      els.forEach(el => { const t = el.textContent.trim(); if (t.length > best.length) best = t; });
      return best.slice(0, 160);
    });
    (reply.length > 60) ? ok('ask NPC (LLM)', `"${reply.slice(0, 90)}..."`) : bad('ask NPC (LLM)', `reply len ${reply.length}`);
    await snap('05-dialogue');
  } catch (e) { bad('ask NPC (LLM)', e.message.slice(0, 80)); await snap('05-dialogue-fail'); }

  // 7. quest offer modal — screenshot + DECLINE (mutex safety)
  try {
    let modal = await p.$('.quest-offer-modal');
    if (!modal) {
      await type('ask herald = is there work for a newcomer', 1500);
      await p.waitForTimeout(20000);
      modal = await p.$('.quest-offer-modal');
    }
    if (modal) {
      await snap('06-quest-offer');
      ok('quest offer modal', (await p.$('.quest-offer-outcome')) ? 'branching picker' : 'linear + wax-seal accept');
      const decline = await p.$('.quest-offer-decline, .quest-offer-close');
      if (decline) await decline.click();
      await p.waitForTimeout(800);
    } else skip('quest offer modal', 'no offer fired (herald absent or none eligible)');
  } catch (e) { bad('quest offer modal', e.message.slice(0, 80)); }
  await p.keyboard.press('Escape').catch(() => {});
  await p.waitForTimeout(600);

  // 8. right-rail modals
  const rail = await p.$$eval('.char-action-btn', els => els.map(e => e.textContent.trim()));
  console.log('rail buttons:', JSON.stringify(rail));
  for (const [rx, shot] of [[/journal/i, '07-journal'], [/map/i, '08-map'], [/sheet/i, '09-sheet'], [/reputation/i, '10-rep'], [/equip/i, '11-equip']]) {
    const label = rail.find(t => rx.test(t));
    if (!label) { skip(`modal ${rx}`, 'no rail button'); continue; }
    try {
      await p.click(`.char-action-btn:has-text("${label}")`, { timeout: 8000 });
      await p.waitForTimeout(2500);
      await snap(shot);
      ok(`modal: ${label}`);
      await p.keyboard.press('Escape');
      await p.waitForTimeout(700);
    } catch (e) { bad(`modal: ${label}`, e.message.slice(0, 60)); await p.keyboard.press('Escape').catch(() => {}); }
  }

  // 9. crafting UI handler (graceful wherever we are)
  try {
    await type('__crafting_ui__', 3000);
    const modal = await p.$('.alchemy-modal, [class*=crafting]');
    modal ? ok('crafting modal', 'station here') : ok('crafting handler', 'no station — graceful: ' + await lastLog());
    await snap('12-crafting');
    await p.keyboard.press('Escape');
  } catch (e) { bad('crafting handler', e.message.slice(0, 60)); }

  // 10. reagents + rep commands
  try { await type('reagents'); ok('reagents cmd', await lastLog()); } catch (e) { bad('reagents cmd', e.message.slice(0, 60)); }
  try { await type('rep'); ok('rep cmd', await lastLog()); } catch (e) { bad('rep cmd', e.message.slice(0, 60)); }

  await snap('13-final');
  console.log('JS errors:', jsErrors.length ? jsErrors : 'none');
  console.log('\n==== SWEEP SUMMARY ====');
  results.forEach(r => console.log(r));
  await b.close();
})();
