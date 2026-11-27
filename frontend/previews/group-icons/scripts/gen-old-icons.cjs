// 一次性工具脚本：把 @vicons/fluent 的旧图标路径导出为预览页可用的 JS 数据
const fs = require('fs')
const path = require('path')

const root = path.resolve(__dirname, '../../../')
const map = {
  default: 'FolderOpen16Regular',
  code: 'Code16Regular',
  board: 'DeveloperBoard20Regular',
  tool: 'Wrench16Regular',
  desktop: 'Desktop16Regular',
  comment: 'Comment16Regular',
  document: 'Document16Regular',
  print: 'Print16Regular',
  database: 'Database20Regular',
  chart: 'ChartMultiple20Regular',
  trending: 'DataTrending16Regular',
  globe: 'Globe16Regular',
  ai: 'Bot20Regular',
  puzzle: 'PuzzlePiece16Regular',
  cloud: 'Cloud16Regular',
  rocket: 'Rocket16Regular',
  design: 'PaintBrush16Regular',
  wand: 'Wand16Regular',
  music: 'MusicNote216Regular',
  play: 'PlayCircle16Regular',
  games: 'Games16Regular',
  briefcase: 'Briefcase16Regular',
  book: 'BookOpen16Regular',
  star: 'Star16Regular',
}

const out = {}
for (const [key, name] of Object.entries(map)) {
  const src = fs.readFileSync(path.join(root, 'node_modules/@vicons/fluent', `${name}.js`), 'utf8')
  const paths = [...src.matchAll(/d: '([^']+)'/g)].map((m) => m[1])
  const viewBox = /viewBox: '([^']+)'/.exec(src)[1]
  out[key] = { name, viewBox, paths }
}

const banner = '// 自动生成（scripts/gen-old-icons.cjs）：@vicons/fluent 单色细线图标路径，仅用于预览页新旧对比\n'
fs.writeFileSync(
  path.join(__dirname, '..', 'old-icons.js'),
  banner + 'window.OLD_ICONS = ' + JSON.stringify(out, null, 1) + '\n',
)
console.log('generated', Object.keys(out).length, 'icons')
