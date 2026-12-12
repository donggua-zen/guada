/* Real Chromium layout regression for ChatInput's container-query toolbar.
 * Run: node scripts/run-electron.cjs scripts/test-chat-input-responsive.cjs
 * Uses production ChatInput CSS with a worst-case toolbar fixture (plan, ring,
 * voice, long model + thinking label, long token limit), not ChatInputMock.
 */
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
app.setPath('userData', path.join(__dirname, '../outputs/chat-input-responsive-electron'));
app.commandLine.appendSwitch('disable-renderer-backgrounding');
const source = fs.readFileSync(path.join(__dirname, '../frontend/src/components/chat/ChatInput.vue'), 'utf8');
const css = source.match(/<style scoped>([\s\S]*?)<\/style>/)[1];
const widths = [744, 600, 521, 520, 519, 480, 400, 381, 380, 379, 360, 341, 340, 339, 320, 300, 281, 280, 279, 266, 240, 220];
const html = `<!doctype html><html><head><meta charset="utf-8"><style>
* { box-sizing: border-box; } body { margin:0; font:14px 'Microsoft YaHei',sans-serif; }
button { font:inherit; } .input-area { padding:12px 8px 10px; border:1px solid #ccc; }
.input-actions { width:100%; display:flex; justify-content:space-between; }
.left-tools { gap:2px; } .run-mode-label,.plan-mode-label,.token-limit-control { font-size:12px; }
.icon { width:16px; height:16px; flex-shrink:0; } .model-name { flex:1;min-width:0;overflow:hidden;white-space:nowrap;text-overflow:ellipsis; }
.thinking { font-size:12px; flex-shrink:0; margin-left:4px; }
.context-ring-btn { width:28px;height:28px;flex-shrink:0;padding:6px; }
${css}
</style></head><body><div class="input-area"><div class="input-actions">
<div class="left-tools"><button class="tool-btn"><i class="icon"></i></button><button class="tool-btn"><i class="icon"></i><span class="run-mode-label">工作区可写</span></button><button class="tool-btn plan-mode-btn"><i class="icon"></i><span class="plan-mode-label">计划模式</span></button></div>
<div class="right-actions"><div class="right-actions-before-slot"><button class="context-ring-btn"></button></div><button class="model-selector-btn"><span class="model-name">very-long-model-name-deepseek-v4.1-flash</span><span class="thinking">中等强度</span></button><button class="tool-btn token-limit-control"><span>1049K</span></button><button class="tool-btn voice-input-btn"><i class="icon"></i></button><button class="send-btn"></button></div>
</div></div></body></html>`;
(async () => {
  await app.whenReady();
  const win = new BrowserWindow({ width:1000,height:500,show:false,webPreferences:{offscreen:true,backgroundThrottling:false} });
  await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
  const rows=[];
  for (const english of [false,true]) {
    const labels = english ? ['Workspace write', 'Plan mode', 'High effort'] : ['工作区可写', '计划模式', '中等强度'];
    await win.webContents.executeJavaScript(`['.run-mode-label','.plan-mode-label','.thinking'].forEach((selector,i)=>document.querySelector(selector).textContent=${JSON.stringify(labels)}[i]);`);
    for (const open of [false,true]) {
      for (const width of widths) {
        await win.webContents.executeJavaScript(`document.querySelector('.input-area').style.width='${width+18}px';document.querySelector('.model-selector-btn').classList.toggle('is-open',${open});`);
        await new Promise(resolve=>setTimeout(resolve,250));
        const row=await win.webContents.executeJavaScript(`(()=>{const q=s=>document.querySelector(s),r=s=>q(s).getBoundingClientRect(),v=s=>getComputedStyle(q(s)).display!=='none';return {width:${width},english:${english},open:${open},label:v('.run-mode-label'),limit:v('.token-limit-control'),model:v('.model-selector-btn'),gap:r('.right-actions').left-r('.left-tools').right,overflow:r('.send-btn').right-r('.input-actions').right,modelWidth:r('.model-selector-btn').width,iconWidths:[...q('.left-tools').querySelectorAll('button')].map(e=>e.getBoundingClientRect().width)}})()`);
        rows.push(row);
      }
    }
  }
  const failures=rows.filter(r=>r.overflow>1||r.gap<7.5||r.iconWidths.some(w=>w<28)||r.label!==(r.width>520)||r.limit!==(r.width>340)||r.model!==(r.width>280));
  fs.mkdirSync(path.join(__dirname,'../outputs'),{recursive:true});
  fs.writeFileSync(path.join(__dirname,'../outputs/chat-input-responsive-results.json'),JSON.stringify({rows,failures},null,2));
  console.log(JSON.stringify({cases:rows.length,failures},null,2));
  assert.equal(failures.length,0,'Toolbar overlaps, clips, shrinks essential buttons, or violates visibility tiers');
  // Optional integration against an already-running dev server; never sends messages.
  const liveUrl = process.argv.find(arg => /^https?:/.test(arg));
  if (liveUrl) {
    win.setContentSize(768,900);
    await win.loadURL(liveUrl);
    for (let i=0;i<100;i++) {
      if (await win.webContents.executeJavaScript(`!!document.querySelector('.input-actions')`)) break;
      await new Promise(resolve=>setTimeout(resolve,100));
    }
    const liveRows=[];
    for (const width of [768,600,540,480,430,414,400,390,375,360,344,340,320]) {
      win.setContentSize(width,900);
      await new Promise(resolve=>setTimeout(resolve,300));
      const row=await win.webContents.executeJavaScript(`(()=>{const q=s=>document.querySelector(s),r=s=>q(s).getBoundingClientRect(),v=s=>getComputedStyle(q(s)).display!=='none';return {viewport:innerWidth,content:r('.input-actions').width,label:v('.run-mode-label'),limit:v('.token-limit-control'),model:v('.model-selector-btn'),gap:r('.right-actions').left-r('.left-tools').right,overflow:r('.send-btn').right-r('.input-actions').right}})()`);
      assert(row.overflow<=1&&row.gap>=7.5,JSON.stringify(row));
      assert.equal(row.label,row.content>520);
      assert.equal(row.limit,row.content>340);
      assert.equal(row.model,row.content>280);
      liveRows.push(row);
    }
    win.setContentSize(430,900);
    await new Promise(resolve=>setTimeout(resolve,300));
    await win.webContents.executeJavaScript(`document.querySelector('.model-selector-btn').click()`);
    await new Promise(resolve=>setTimeout(resolve,500));
    const modelOpen=await win.webContents.executeJavaScript(`!!document.querySelector('.gd-popover')`);
    assert(modelOpen,'Model selector should open');
    win.setContentSize(320,900);
    await new Promise(resolve=>setTimeout(resolve,500));
    assert.equal(await win.webContents.executeJavaScript(`!!document.querySelector('.gd-popover')`),false,'Hidden model anchor must close popover');
    win.setContentSize(430,900);
    await new Promise(resolve=>setTimeout(resolve,300));
    await win.webContents.executeJavaScript(`document.querySelector('.token-limit-control').click()`);
    await new Promise(resolve=>setTimeout(resolve,300));
    assert(await win.webContents.executeJavaScript(`!!document.querySelector('.gd-popover')`),'Token limit popover should open');
    win.setContentSize(375,900);
    await new Promise(resolve=>setTimeout(resolve,500));
    assert.equal(await win.webContents.executeJavaScript(`!!document.querySelector('.gd-popover')`),false,'Hidden token anchor must close popover');
    fs.writeFileSync(path.join(__dirname,'../outputs/chat-input-responsive-live.json'),JSON.stringify(liveRows,null,2));
    console.log(JSON.stringify({liveRows,interactions:'Model and token popovers open and close across breakpoints'},null,2));
  }
  win.destroy();app.exit(0);
})().catch(error=>{console.error(error);app.exit(1)});
