// Start the frontend dev server, then: node scripts/run-electron.cjs scripts/test-avatar-crop.cjs
// Real Vue component and canvas, isolated from profile uploads.
const { app, BrowserWindow } = require('electron')
const path = require('node:path')
const assert = require('node:assert/strict')
const fs = require('node:fs')
app.setPath('userData', path.resolve('outputs/avatar-crop-electron'))

async function exercise(width, height) {
  const q = selector => document.querySelector(selector)
  const rect = selector => q(selector).getBoundingClientRect()
  async function waitFor(condition) {
    const end = performance.now() + 5000
    while (!condition()) {
      if (performance.now() > end) throw Error(`Timeout: ${condition}`)
      await new Promise(resolve => setTimeout(resolve, 20))
    }
  }
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')
  const gradient = ctx.createLinearGradient(0, 0, width, height)
  gradient.addColorStop(0, '#e4ab68')
  gradient.addColorStop(1, '#3874ae')
  ctx.fillStyle = gradient
  ctx.fillRect(0, 0, width, height)
  ctx.fillStyle = '#fbe7c2'
  ctx.beginPath()
  ctx.arc(width / 2, height / 2, Math.min(width, height) / 3, 0, Math.PI * 2)
  ctx.fill()
  const blob = await new Promise(resolve => canvas.toBlob(resolve))
  const file = new File([blob], 'photo.png', { type: blob.type })
  const picker = q('input[type=file]')
  const pick = async () => {
    // Clearing the file input also empties the assigned FileList in Chromium.
    const data = new DataTransfer()
    data.items.add(file)
    picker.files = data.files
    if (picker.files.length !== 1) throw Error('No file supplied to picker')
    picker.dispatchEvent(new Event('change'))
    await waitFor(() => q('.crop-preview img')?.naturalWidth && !q('.l-dialog-fade-enter-active'))
    if (picker.value) throw Error('The same file must be selectable again')
  }
  await pick()
  if (innerWidth === 320) {
    const oldSrc = q('.avatar-preview img')?.src
    q('.crop-tools button:nth-of-type(2)').click()
    await waitFor(() => Number(q('input[type=range]').value) > 100)
    q('.l-dialog__footer button').click()
    await waitFor(() => !q('.crop-stage'))
    if (oldSrc !== q('.avatar-preview img')?.src) throw Error('Cancel changed the avatar')
    await pick()
  }
  const body = q('.avatar-crop-dialog .l-dialog__body')
  const stage = rect('.crop-stage')
  const img = rect('.vue-advanced-cropper__image')
  const stencil = rect('.vue-rectangle-stencil')
  const slider = q('input[type=range]')
  const percent = () => parseInt(q('.crop-percent').textContent)
  const frame = {
    viewport: [innerWidth, innerHeight], source: [width, height], zoom: percent(),
    overflow: [body.scrollWidth - body.clientWidth, body.scrollHeight - body.clientHeight],
    stage: [stage.width, stage.height], image: [img.width, img.height],
    square: Math.abs(stencil.width - stencil.height) < 1,
    inside: img.left >= stage.left - 1 && img.top >= stage.top - 1 && img.right <= stage.right + 1 && img.bottom <= stage.bottom + 1,
  }
  window.testCrop = async () => {
    const change = value => {
      slider.value = String(value)
      slider.dispatchEvent(new Event('input', { bubbles: true }))
    }
    change(200)
    await waitFor(() => percent() === 200)
    const factor = rect('.vue-advanced-cropper__image').width / img.width
    const center = { clientX: stencil.x + stencil.width / 2, clientY: stencil.y + stencil.height / 2 }
    const mouse = (el, type, opts) => el.dispatchEvent(new MouseEvent(type, { ...opts, bubbles: true, cancelable: true }))
    mouse(document.elementFromPoint(center.clientX, center.clientY), 'mousedown', center)
    mouse(window, 'mousemove', { clientX: center.clientX + 10, clientY: center.clientY + 10 })
    mouse(window, 'mouseup', center)
    const moved = () => Math.abs(rect('.vue-rectangle-stencil').x - stencil.x) > 2 || Math.abs(rect('.vue-rectangle-stencil').y - stencil.y) > 2
    await waitFor(moved)
    q('.vue-advanced-cropper__cropper-wrapper').dispatchEvent(new WheelEvent('wheel', { ...center, deltaY: -100, bubbles: true, cancelable: true }))
    await waitFor(() => percent() > 200 && Number(slider.value) === percent())
    const surface = q('.vue-advanced-cropper__cropper-wrapper')
    const pinch = (type, radius) => {
      const touches = radius ? [-radius, radius].map((dx, identifier) => new Touch({
        identifier, target: surface, clientX: center.clientX + dx, clientY: center.clientY,
        pageX: center.clientX + dx, pageY: center.clientY,
      })) : []
      surface.dispatchEvent(new TouchEvent(type, { touches, targetTouches: touches, changedTouches: touches, bubbles: true, cancelable: true }))
    }
    const beforePinch = percent()
    pinch('touchstart', 30)
    pinch('touchmove', 48)
    pinch('touchend', 0)
    await waitFor(() => percent() > beforePinch && Number(slider.value) === percent())
    const buttons = document.querySelectorAll('.crop-tools button')
    buttons[2].click()
    await waitFor(() => q('.vue-advanced-cropper__image').style.transform.includes('90deg'))
    buttons[3].click()
    await waitFor(() => percent() === 100 && !q('.vue-advanced-cropper__image').style.transform.includes('90deg'))
    change(800)
    await waitFor(() => percent() === 800)
    change(100)
    await waitFor(() => percent() === 100)
    let output
    window.addEventListener('cropped', async ({detail}) => {
      const bitmap = await createImageBitmap(detail)
      output = [bitmap.width, bitmap.height, detail.type]
      bitmap.close()
    }, { once: true })
    q('.l-dialog__footer [data-variant=primary]').click()
    await waitFor(() => output && !q('.crop-stage'))
    return { factor, output }
  }
  return frame
}

async function main() {
  await app.whenReady()
  const win = new BrowserWindow({ show: false, webPreferences: { offscreen: true, backgroundThrottling: false } })
  const run = code => win.webContents.executeJavaScript(code)
  win.webContents.on('console-message', details => {
    if (['error', 'warning'].includes(details.level)) console.error(details.message.slice(0, 300))
  })
  await win.loadURL('http://localhost:5173/previews/avatar-crop/')
  for (const [w, h, iw, ih] of [[1280, 800, 900, 2700], [320, 568, 480, 3840], [390, 844, 3200, 600], [844, 390, 900, 900], [1024, 768, 3200, 600]]) {
    win.setContentSize(w, h)
    const frame = await run(`(${exercise})(${iw}, ${ih})`)
    console.log(JSON.stringify(frame))
    if (w === 1280 || w === 320) fs.writeFileSync(`outputs/avatar-crop-${w}.png`, (await win.webContents.capturePage()).toPNG())
    assert.deepEqual(frame.overflow, [0, 0])
    assert.equal(frame.zoom, 100)
    assert(frame.inside && frame.square && frame.image[0] > 0)
    assert(Math.abs(frame.image[0] / frame.image[1] - iw / ih) < 0.01)
    const { factor, output } = await run('window.testCrop()')
    assert(Math.abs(factor - 2) < 0.01)
    assert.deepEqual(output, [500, 500, 'image/png'])
  }
  win.destroy()
  app.exit(0)
}
main().catch(error => { console.error(error); app.exit(1) })
