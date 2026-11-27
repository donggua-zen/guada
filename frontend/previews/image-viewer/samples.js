const svgUrl = (content) => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(content)}`
const frame = (width, height, content, background = '') => svgUrl(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${background ? `<rect width="100%" height="100%" fill="${background}"/>` : ''}${content}</svg>`)

const landscape = frame(1920, 1200, `
  <defs>
    <linearGradient id="sky" x2="0" y2="1"><stop stop-color="#849eac"/><stop offset=".65" stop-color="#d4d9cd"/><stop offset="1" stop-color="#e8d9b9"/></linearGradient>
    <linearGradient id="water" x2="0" y2="1"><stop stop-color="#738e8c"/><stop offset="1" stop-color="#2b5257"/></linearGradient>
    <linearGradient id="ridge" x2="1" y2="1"><stop stop-color="#79908b"/><stop offset="1" stop-color="#344f54"/></linearGradient>
    <radialGradient id="glow"><stop stop-color="#fff2ca" stop-opacity=".65"/><stop offset="1" stop-color="#fff2ca" stop-opacity="0"/></radialGradient>
    <filter id="grain"><feTurbulence type="fractalNoise" baseFrequency=".8" numOctaves="3" stitchTiles="stitch"/><feColorMatrix type="saturate" values="0"/><feComponentTransfer><feFuncA type="linear" slope=".07"/></feComponentTransfer><feBlend in="SourceGraphic" mode="soft-light"/></filter>
  </defs>
  <g filter="url(#grain)">
    <path fill="url(#sky)" d="M0 0h1920v1200H0z"/>
    <circle cx="1335" cy="302" r="320" fill="url(#glow)"/><circle cx="1335" cy="302" r="62" fill="#f6e5b9"/>
    <path fill="#9eafb0" d="M0 636L182 493l96 60 193-273 155 189 132-127 174 238 151-104 182 183 145-171 143 151 178-187 189 191v557H0z"/>
    <path fill="#d9e0d6" d="m341 468 130-188 155 189-114-70-44 12-38-57-26 86-25-18z"/>
    <path fill="#cbd8cf" d="m681 433 77-91 116 158-86-62-23 12-24-43-25 31z"/>
    <path fill="url(#ridge)" d="M0 673 175 578l138 63 255-140 214 183 117-65 147 104 175-89 220 136 223-146 256 133v443H0z"/>
    <path fill="url(#water)" d="M0 788q410-28 817 15t1103-14v411H0z"/>
    <path fill="#adc0ae" opacity=".2" d="m1308 803 77 1 167 396h-419z"/>
    ${Array.from({ length: 26 }, (_, i) => `<path d="M${(i * 137) % 1800} ${830 + i * 13}h${60 + (i * 43) % 340}" stroke="#d5ddc7" stroke-opacity="${0.08 + (i % 3) * 0.035}" stroke-width="${i % 2 + 1}"/>`).join('')}
    <path fill="#203e43" d="M0 1027q191-70 345 9t324 164H0z"/>
    <path fill="#233e40" d="m1590 1200 330-264v264z"/>
    ${[95, 165, 260, 1780, 1860].map((x, i) => `<g transform="translate(${x} ${930 - i % 2 * 75})" fill="#213e40"><path d="m0-190-61 136h39l-54 111h56V90H20V57h56L22-54h39z"/><path d="M-4-70h8V95h-8z"/></g>`).join('')}
    <path d="m1030 980 85 0-13 13h-59z" fill="#dbb980"/><path d="M1069 976v-30" stroke="#384b49" stroke-width="4"/>
  </g>
  <g fill="#f6f1df" font-family="Georgia,serif"><text x="93" y="130" font-size="20" letter-spacing="8">QUIET PLACES / 001</text><text x="89" y="217" font-size="76" letter-spacing="-2">Somewhere, slowly.</text></g>
  <text x="97" y="1117" fill="#e7e9d7" font-family="sans-serif" font-size="16" letter-spacing="5">AN ORIGINAL LANDSCAPE · VIEWER SAMPLE</text>
`)

const report = frame(1100, 2600, `
  <defs><linearGradient id="cover" x2="1" y2="1"><stop stop-color="#e3ece6"/><stop offset="1" stop-color="#cadcd0"/></linearGradient></defs>
  <path fill="url(#cover)" d="M0 0h1100v650H0z"/>
  <g font-family="'Microsoft YaHei','PingFang SC',sans-serif">
    <text x="86" y="105" fill="#526b5a" font-size="20" letter-spacing="5">STUDIO NOTES / DESIGN RESEARCH</text>
    <text x="80" y="245" fill="#233f30" font-size="72" font-weight="700">让细节，清晰可见。</text>
    <text x="85" y="310" fill="#526b5a" font-size="25">图片查看体验 · 交互设计观察</text>
    <path d="M86 364h928" stroke="#90a897"/>
    <text x="86" y="417" fill="#526b5a" font-size="20">示例长图 / 用于测试原始尺寸、缩放与纵向拖动</text>
    <rect x="86" y="480" width="200" height="66" rx="33" fill="#284d39"/>
    <text x="186" y="522" text-anchor="middle" fill="#fff" font-size="22">交互预览样张</text>
    <text x="86" y="770" fill="#789480" font-size="18" letter-spacing="3">01 / OBSERVATION</text>
    <text x="84" y="840" fill="#253b2e" font-size="43" font-weight="700">先看全貌，再走进细节</text>
    ${['一张完整的图片，是理解信息的起点。','当截图、图表和长文被压缩进屏幕，','自然的缩放和平移，让阅读重新变得轻松。'].map((t, i) => `<text x="86" y="916" dy="${i * 48}" fill="#637067" font-size="25">${t}</text>`).join('')}
    <rect x="86" y="1095" width="928" height="340" rx="22" fill="#eef2ec"/>
    <circle cx="275" cy="1265" r="94" fill="#d5e2d5"/>
    <circle cx="275" cy="1265" r="54" fill="#7a9b7e"/>
    <path d="M375 1265h100" stroke="#9eb39e" stroke-width="2" stroke-dasharray="6 8"/>
    <text x="520" y="1220" fill="#344d3a" font-size="30" font-weight="700">围绕你的关注点放大</text>
    <text x="520" y="1280" fill="#718175" font-size="22">鼠标在哪里，细节就在哪里。</text>
    <text x="520" y="1320" fill="#718175" font-size="22">拖动查看，缩小回到全貌。</text>
    <text x="86" y="1570" fill="#789480" font-size="18" letter-spacing="3">02 / PRINCIPLES</text>
    ${[['01', '稳定', '缩放时，关注点始终留在原处。'], ['02', '直接', '抓住图片，就能移动到想看的位置。'], ['03', '可恢复', '随时回到适应窗口，重新开始。']].map(([n, title, text], i) => `<g transform="translate(0 ${i * 175})"><path d="M86 1620h928" stroke="#e1e7de"/><text x="88" y="1690" fill="#8ba18c" font-size="28">${n}</text><text x="188" y="1690" fill="#2f4936" font-size="32" font-weight="700">${title}</text><text x="188" y="1740" fill="#738076" font-size="23">${text}</text></g>`).join('')}
    <rect x="86" y="2230" width="928" height="200" rx="22" fill="#2c4935"/>
    <text x="130" y="2310" fill="#e4eddd" font-size="30">你已经看到长图的底部。</text>
    <text x="130" y="2370" fill="#aabfa8" font-size="23">试试按 0，或者点击「适应」回到全貌。</text>
    <text x="86" y="2520" fill="#8a9589" font-size="17" letter-spacing="3">IMAGE VIEWER / ORIGINAL DEMO CONTENT / 1100 × 2600</text>
  </g>
`, '#fafbf7')

const transparent = frame(960, 960, `
  <defs><linearGradient id="mint" x2="1" y2="1"><stop stop-color="#c7efd5"/><stop offset=".5" stop-color="#73b7a0"/><stop offset="1" stop-color="#427d79"/></linearGradient><linearGradient id="edge" x2="1" y2="1"><stop stop-color="#e6f9e9"/><stop offset="1" stop-color="#8ec7af"/></linearGradient><filter id="shadow"><feDropShadow dx="0" dy="30" stdDeviation="24" flood-color="#142a22" flood-opacity=".25"/></filter></defs>
  <g transform="translate(480 460) rotate(-18)" filter="url(#shadow)"><rect x="-262" y="-262" width="524" height="524" rx="145" fill="url(#mint)"/><rect x="-242" y="-242" width="484" height="484" rx="127" fill="none" stroke="url(#edge)" stroke-width="2"/><path d="M-119 52V-66c0-56 42-98 98-98h39c55 0 96 38 96 91 0 52-37 85-89 85h-73v102" fill="none" stroke="#edf9e9" stroke-width="50" stroke-linecap="round" stroke-linejoin="round"/><circle cx="105" cy="126" r="27" fill="#e0f2d5"/></g>
  <g fill="#a9c9b5"><circle cx="167" cy="200" r="14"/><circle cx="800" cy="684" r="9"/><path d="m805 192 7 21 22 7-22 8-7 21-8-21-21-8 21-7z"/></g>
`)

const small = frame(320, 240, `<rect x="18" y="18" width="284" height="204" rx="16" fill="#e6eddc"/><circle cx="233" cy="79" r="27" fill="#dbac74"/><path d="m18 180 78-87 78 96 41-48 87 65v16H18z" fill="#7f9980"/><path d="m18 202 87-56 81 76H18z" fill="#4e715c"/><text x="34" y="52" fill="#526c54" font-family="sans-serif" font-size="11" letter-spacing="2">A LITTLE MOMENT</text>`, '#f5f1e7')

export const samples = [
  { id: 'landscape', name: 'Somewhere, slowly.svg', src: landscape, label: '风景插画', description: '试试滚轮放大远处的小船', kind: '1920 × 1200' },
  { id: 'report', name: '图片查看体验 · 设计长图.svg', src: report, label: '长图阅读', description: '原始尺寸下拖动阅读细节', kind: '1100 × 2600' },
  { id: 'transparent', name: 'Mint · 透明素材.svg', src: transparent, label: '透明素材', description: '检查透明背景与旋转效果', kind: '960 × 960 · 透明' },
  { id: 'small', name: 'A little moment.svg', src: small, label: '小尺寸图片', description: '默认不放大，也可以查看像素', kind: '320 × 240' },
]
