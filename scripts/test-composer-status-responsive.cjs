// Chromium regression using production capsule/row CSS, no session mutations.
// node scripts/run-electron.cjs scripts/test-composer-status-responsive.cjs
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
app.setPath('userData',path.join(__dirname,'../outputs/composer-status-electron'));
const source=fs.readFileSync(path.join(__dirname,'../frontend/src/components/chat/ComposerStatusBar.vue'),'utf8');
const capsuleCSS=source.match(/<style scoped>([\s\S]*?)<\/style>/)[1];
const panel=fs.readFileSync(path.join(__dirname,'../frontend/src/components/chat/ChatPanel.vue'),'utf8');
const rowCSS=panel.slice(panel.indexOf('.composer-status-row {'),panel.indexOf('/* 事件回合外壳')) .replace(/:deep\(([^)]+)\)/g,'$1');
const widths=[1440,1024,768,600,549,548,540,480,430,414,400,390,375,360,344,340,320];
const fixture=`<!doctype html><html><head><meta charset="utf-8"><style>
*{box-sizing:border-box}body{margin:0;font:14px 'Microsoft YaHei',sans-serif;--gd-color-border:#ccc;--gd-color-surface:#fff;--gd-color-text-gray:#666;--gd-color-success:green;--gd-color-surface-border:#ddd}
.host{position:relative;margin:0 18px;height:850px}.anchor{position:absolute;bottom:0;width:100%}.scroll-button{width:28px;height:28px;border:1px solid #ccc}html.mobile .scroll-button{width:36px;height:36px}
${capsuleCSS}\n${rowCSS}
</style></head><body><div class="host"><div class="anchor"><div class="composer-status-row"><div class="composer-status-bar"><div class="csb-capsule"></div></div><div class="scroll-btn-slot"><button class="scroll-button">⌄</button></div></div></div></div></body></html>`;
(async()=>{
 await app.whenReady();
 const win=new BrowserWindow({width:1000,height:900,show:false,webPreferences:{offscreen:true,backgroundThrottling:false}});
 await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(fixture)}`);
 const rows=[];
 for(const mobile of [false,true])for(const english of [false,true])for(const combo of ['todo','todo-agent','todo-process-browser','all'])for(const width of widths){
  win.setContentSize(width,900);
  const status=english?'In progress':'进行中';
  const text=english?'Locate composer responsive implementation and available previews':'定位输入框响应式实现及可用预览测试方式';
  const seg=(label,count,bg=false)=>`<span class="csb-seg ${bg?'csb-seg--bg':''}"><span class="csb-icon">${bg?'●':'→'}</span>${bg?'':`<span class="csb-text csb-text--detail">${text}</span><span class="csb-text csb-text--compact">${label}</span>`}<span class="csb-count">${count}</span></span>`;
  const content=(combo==='all'?seg(status,'10'): '')+seg(status,'0/3')+(combo==='all'||combo==='todo-process-browser'?seg('',12,true):'')+(combo==='todo-agent'||combo==='all'?seg('',1,true):'')+(combo==='all'||combo==='todo-process-browser'?seg('',5,true):'');
  await win.webContents.executeJavaScript(`document.documentElement.classList.toggle('mobile',${mobile});document.querySelector('.composer-status-bar').classList.toggle('is-mobile',${mobile});document.querySelector('.csb-capsule').innerHTML=${JSON.stringify(content)}`);
  await new Promise(r=>setTimeout(r,30));
  const row=await win.webContents.executeJavaScript(`(()=>{const cap=document.querySelector('.csb-capsule'),c=cap.getBoundingClientRect(),button=document.querySelector('.scroll-button').getBoundingClientRect();return {width:innerWidth,mobile:${mobile},english:${english},combo:${JSON.stringify(combo)},capsule:{x:c.x,right:c.right,height:c.height},buttonRight:button.right,compact:[...document.querySelectorAll('.csb-text--compact')].every(e=>getComputedStyle(e).display!=='none'),counts:[...cap.querySelectorAll('.csb-count')].map(e=>{const r=e.getBoundingClientRect(),p=e.parentElement.getBoundingClientRect();return {left:r.left-p.left,right:p.right-r.right,outerRight:c.right-r.right,y:r.y}})}})()`);
  assert(row.capsule.x>=0&&row.capsule.right<=width&&row.buttonRight<=width,JSON.stringify(row));
  assert(row.counts.every(c=>c.right>=7.5&&c.outerRight>=7.5),`Count padding: ${JSON.stringify(row)}`);
  assert.equal(row.compact,mobile||(width-36-72<=440));
  if (!mobile && !row.compact) {
    assert.equal(row.capsule.height,28,`Desktop capsule must remain single-line: ${JSON.stringify(row)}`);
    assert(row.counts.every(c=>Math.abs(c.y-row.counts[0].y)<1),`Desktop counts must share one row: ${JSON.stringify(row)}`);
  }
  rows.push(row);
 }
 fs.mkdirSync(path.join(__dirname,'../outputs'),{recursive:true});
 fs.writeFileSync(path.join(__dirname,'../outputs/composer-status-responsive.json'),JSON.stringify(rows,null,2));
 // Retain a representative visual, at 390px with todo + subagent.
 win.setContentSize(390,900);
 await win.webContents.executeJavaScript(`document.documentElement.classList.add('mobile');document.querySelector('.composer-status-bar').classList.add('is-mobile');document.querySelector('.csb-capsule').innerHTML='<span class="csb-seg"><span class="csb-icon">→</span><span class="csb-text csb-text--compact">进行中</span><span class="csb-count">0/3</span></span><span class="csb-seg csb-seg--bg"><span class="csb-icon">●</span><span class="csb-count">1</span></span>'`);
 await new Promise(r=>setTimeout(r,100));
 fs.writeFileSync(path.join(__dirname,'../outputs/composer-status-mobile.png'),(await win.webContents.capturePage()).toPNG());
 console.log(JSON.stringify({cases:rows.length,failures:0,screenshot:'outputs/composer-status-mobile.png'}));
 win.destroy();app.exit(0);
})().catch(e=>{console.error(e);app.exit(1)});
