// 用真实 Chromium DOM 验证浮层组件；需要本地 Vite 服务，不执行真实插件安装。
// node scripts/run-electron.cjs scripts/test-overlay-electron.cjs
const { app, BrowserWindow } = require('electron')
const path = require('node:path')
app.setPath('userData', path.join(__dirname, '../tmp/overlay-regression-profile'))

async function run() {
  await app.whenReady()
  const win = new BrowserWindow({ show: true, width: 1000, height: 800, focusable: false, skipTaskbar: true, webPreferences: { backgroundThrottling: false } })
  // 加载同源静态资源以便导入 Vite 模块，不启动应用主界面。
  await win.loadURL('http://localhost:5173/favicon.ico')
  const result = await win.webContents.executeJavaScript(`(async () => {
    document.body.innerHTML = '<main id="fixture"></main>'
    const style = document.createElement('style')
    style.textContent = '* { --gd-motion-duration-dialog: 0.01s; transition-duration: 0.01s !important; }'
    document.head.append(style)
    const dialogSource = await (await fetch('/src/components/ui/GdDialog.vue')).text()
    const vueUrl = dialogSource.match(/from "([^\"]*deps\\/vue\\.js[^\"]*)"/)[1]
    const { createApp, h, ref, nextTick } = await import(vueUrl)
    const { default: Dialog } = await import('/src/components/ui/GdDialog.vue')
    const { default: Drawer } = await import('/src/components/ui/GdDrawer.vue')
    const checks = []
    function check(condition, message) {
      if (!condition) throw new Error(message)
      checks.push(message)
    }
    const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
    async function settle() { await nextTick(); await delay(80) }
    const shown = el => !!el && getComputedStyle(el).display !== 'none'
    const overlay = name => document.querySelector('[data-test="' + name + '"]').closest('.gd-dialog__overlay, .gd-drawer__overlay')
    const z = name => Number(overlay(name).style.zIndex)
    document.body.style.overflow = 'auto'
    const first = ref(false), second = ref(false), drawer = ref(false)
    const host = document.querySelector('#fixture')
    let fixture = createApp({ render: () => h('div', [
      h(Dialog, { modelValue: first.value, 'onUpdate:modelValue': v => first.value = v, title: 'First', 'data-test': 'first' }, () => 'first'),
      h(Dialog, { modelValue: second.value, 'onUpdate:modelValue': v => second.value = v, title: 'Second', 'data-test': 'second' }, () => 'second'),
      h(Drawer, { modelValue: drawer.value, 'onUpdate:modelValue': v => drawer.value = v, title: 'Drawer', 'data-test': 'drawer' }, () => 'drawer'),
    ]) })
    fixture.mount(host)
    first.value = true; await settle()
    first.value = false; await settle()
    first.value = true; await settle()
    second.value = true; await settle()
    check(z('second') > z('first'), '反复打开详情后，新弹窗仍位于上层')
    drawer.value = true; await settle()
    check(z('drawer') > z('second'), '新抽屉位于现有弹窗上层')
    first.value = false; await settle()
    check(document.body.style.overflow === 'hidden', '关闭下层弹窗不提前释放滚动锁')
    second.value = false; await settle()
    check(document.body.style.overflow === 'hidden', '仅剩抽屉时仍锁定页面滚动')
    first.value = true; await settle()
    check(z('first') > z('drawer'), '抽屉内新开的弹窗位于抽屉上层')
    fixture.unmount(); await settle()
    check(document.body.style.overflow === 'auto', '全部卸载后恢复原滚动样式')

    fixture = createApp({ render: () => h(Drawer, { modelValue: true, title: 'Initial', 'data-test': 'initial' }, () => 'initial') })
    fixture.mount(host); await settle()
    check(Number.isFinite(z('initial')) && z('initial') > 2000 && document.body.style.overflow === 'hidden', '初始可见的抽屉也分配层级并锁定滚动')
    fixture.unmount(); await settle()

    const marketSource = await (await fetch('/src/components/plugins/PluginMarket.vue')).text()
    const apiUrl = marketSource.match(/import \\{ apiService \\} from "([^\"]+)"/)[1]
    const { apiService } = await import(apiUrl)
    const { default: Market } = await import('/src/components/plugins/PluginMarket.vue')
    const { i18n } = await import('/src/locales/index.ts')
    const plugin = { id: 'overlay-fixture', name: 'Overlay Fixture', description: 'regression', tags: [], downloads: 1, latest: { version: '1.0.0' }, source: { install: 'github:fixture/plugin' } }
    let installs = 0
    apiService.fetchMarketList = async () => ({ items: [plugin], pagination: { page: 1, pageSize: 12, total: 1, totalPages: 1 } })
    apiService.fetchMarketTags = async () => ({ tags: [] })
    apiService.queryPlugins = async () => ({ plugins: [] })
    apiService.fetchMarketDetail = async () => plugin
    apiService.installFromMarket = async () => { installs++; return { jobId: 'fixture-job' } }
    apiService.getInstallLog = async () => ({ log: ['fixture installed'], done: true, result: { success: true } })
    apiService.cancelInstall = async () => ({})
    fixture = createApp({ render: () => h(Market, { active: true }) })
    fixture.use(i18n)
    fixture.mount(host); await settle()
    const name = Array.from(host.querySelectorAll('span')).find(el => el.textContent.trim() === plugin.name)
    check(!!name, '市场测试插件正常展示')
    name.click(); await settle()
    const visibleDialogs = () => Array.from(document.querySelectorAll('.gd-dialog__overlay')).filter(shown)
    let detail = visibleDialogs()[0]
    check(!!detail && detail.textContent.includes(plugin.name), '点击列表打开详情')
    const installButton = Array.from(detail.querySelectorAll('button')).find(el => el.textContent.trim() === '安装')
    check(!!installButton, '详情中存在安装入口')
    installButton.click(); await nextTick()
    const progress = visibleDialogs().find(el => el.querySelector('.market-install-terminal'))
    check(installs === 1 && !!progress, '点击安装仅启动一次安装并展示进度')
    check(Number(progress.style.zIndex) > Number(detail.style.zIndex), '安装进度在详情退场动画期间也位于上层')
    await settle()
    await delay(400)
    check(visibleDialogs().length === 1 && visibleDialogs()[0] === progress, '安装后详情自动关闭，仅保留安装窗口')
    fixture.unmount(); await settle()
    check(document.body.style.overflow === 'auto', '安装流程卸载后滚动锁正确释放')
    return checks
  })()`)
  console.log(JSON.stringify({ passed: result.length, checks: result }, null, 2))
  win.destroy()
}
run().then(() => app.exit(0)).catch(error => {
  console.error(error)
  app.exit(1)
})
