import { markRaw, type Component } from 'vue'
import {
  Airplane20Regular,
  AnimalCat16Regular,
  Beaker16Regular,
  BookOpen16Regular,
  Bot20Regular,
  Briefcase16Regular,
  Bug16Regular,
  CalendarLtr16Regular,
  Camera16Regular,
  ChartMultiple20Regular,
  Cloud16Regular,
  Code16Regular,
  Color16Regular,
  Comment16Regular,
  Database20Regular,
  DataTrending16Regular,
  Desktop16Regular,
  DeveloperBoard20Regular,
  Document16Regular,
  DrinkCoffee16Regular,
  Dumbbell16Regular,
  Edit16Regular,
  FolderOpen16Regular,
  Games16Regular,
  Gift16Regular,
  Globe16Regular,
  HatGraduation16Regular,
  Heart16Regular,
  Home16Regular,
  LeafTwo16Regular,
  Lightbulb16Regular,
  Mic16Regular,
  Money16Regular,
  MusicNote216Regular,
  PaintBrush16Regular,
  People16Regular,
  PlayCircle16Regular,
  Print16Regular,
  PuzzlePiece16Regular,
  Rocket16Regular,
  Scales24Regular,
  ShieldCheckmark16Regular,
  Star16Regular,
  Stethoscope20Regular,
  Target16Regular,
  Wand16Regular,
  WindowConsole20Regular,
  Wrench16Regular,
} from '@vicons/fluent'

function icon(component: Component, keywords: string) {
  return { component: markRaw(component), keywords }
}

/** 顺序即选择器的行序；保留已落库的语义 key，不依赖组件名或数组下标。 */
const ICONS = {
  money: icon(Money16Regular, '财务 理财 投资 finance cash budget'),
  book: icon(BookOpen16Regular, '书 阅读 笔记 reading study'),
  education: icon(HatGraduation16Regular, '学校 毕业 学习 school graduation'),
  edit: icon(Edit16Regular, '铅笔 编辑 写作 write pencil'),
  design: icon(PaintBrush16Regular, '画笔 绘画 art brush'),
  code: icon(Code16Regular, '编程 开发 程序 programming development'),
  terminal: icon(WindowConsole20Regular, '命令行 控制台 shell console cli'),

  music: icon(MusicNote216Regular, '音符 歌曲 audio song'),
  play: icon(PlayCircle16Regular, '视频 电影 video movie'),
  games: icon(Games16Regular, '手柄 controller'),
  palette: icon(Color16Regular, '颜色 绘画 设计 art color'),
  health: icon(Stethoscope20Regular, '健康 听诊器 medical doctor'),
  puzzle: icon(PuzzlePiece16Regular, '插件 扩展 plugin extension'),
  camera: icon(Camera16Regular, '相机 拍照 photo'),
  briefcase: icon(Briefcase16Regular, '公文包 办公 business office'),

  chart: icon(ChartMultiple20Regular, '统计 分析 data analytics'),
  trending: icon(DataTrending16Regular, '增长 折线图 股票 growth stocks'),
  fitness: icon(Dumbbell16Regular, '哑铃 运动 gym sport'),
  document: icon(Document16Regular, '文件 资料 file text'),
  law: icon(Scales24Regular, '天平 法律 legal scales'),
  mic: icon(Mic16Regular, '录音 麦克风 播客 audio podcast microphone'),
  travel: icon(Airplane20Regular, '飞机 旅游 airplane flight'),
  globe: icon(Globe16Regular, '地球 网络 互联网 web world'),

  tool: icon(Wrench16Regular, '扳手 维修 wrench repair'),
  pet: icon(AnimalCat16Regular, '猫 动物 cat animal'),
  science: icon(Beaker16Regular, '科学 研究 化学 烧杯 research lab'),
  ai: icon(Bot20Regular, '人工智能 机器人 智能体 bot agent'),
  heart: icon(Heart16Regular, '爱 喜欢 love favorite'),
  nature: icon(LeafTwo16Regular, '叶子 植物 环保 leaf plant'),
  rocket: icon(Rocket16Regular, '火箭 上线 launch deploy'),
  star: icon(Star16Regular, '星星 重要 favorite'),

  board: icon(DeveloperBoard20Regular, '芯片 硬件 chip hardware'),
  desktop: icon(Desktop16Regular, '电脑 显示器 computer monitor'),
  comment: icon(Comment16Regular, '聊天 对话 沟通 chat message'),
  print: icon(Print16Regular, '打印机 printer'),
  database: icon(Database20Regular, '数据库 存储 storage sql'),
  cloud: icon(Cloud16Regular, '部署 服务器 server hosting'),
  wand: icon(Wand16Regular, '魔杖 特效 magic effects'),
  calendar: icon(CalendarLtr16Regular, '时间 日程 计划 schedule time'),

  home: icon(Home16Regular, '家 房子 house'),
  coffee: icon(DrinkCoffee16Regular, '饮品 休息 drink break'),
  idea: icon(Lightbulb16Regular, '想法 灯泡 创意 lightbulb inspiration'),
  target: icon(Target16Regular, '靶心 任务 goal task'),
  bug: icon(Bug16Regular, '错误 问题 测试 虫子 debug test'),
  security: icon(ShieldCheckmark16Regular, '盾牌 保护 隐私 shield privacy'),
  team: icon(People16Regular, '成员 人员 协作 people users'),
  gift: icon(Gift16Regular, '礼盒 惊喜 present'),
}

export type GroupIconKey = keyof typeof ICONS
export const DEFAULT_GROUP_ICON = markRaw(FolderOpen16Regular)
export const GROUP_ICON_OPTIONS = [
  { key: null, component: DEFAULT_GROUP_ICON, keywords: '文件夹 目录 项目 folder directory project' },
  ...(Object.keys(ICONS) as GroupIconKey[]).map(key => ({ key, ...ICONS[key] })),
]

export const GROUP_ICON_COLORS = ['theme', 'neutral', 'red', 'orange', 'gold', 'green', 'blue', 'purple'] as const
export type GroupIconColor = typeof GROUP_ICON_COLORS[number]

export function isGroupIconKey(value: string): value is GroupIconKey {
  return Object.prototype.hasOwnProperty.call(ICONS, value)
}

/** 主题色沿用无后缀的语义 key，默认文件夹仍为 null，不固化当前主题的色值。 */
export function encodeGroupIcon(key: GroupIconKey | null, color: GroupIconColor): string | null {
  return color === 'theme' ? key : `${key ?? 'folder'}-${color}`
}

// 旧粉色只用于回显，不再占用色板位置。
type DisplayColor = GroupIconColor | 'pink'

export function groupIconColor(color: DisplayColor) {
  return color === 'theme' ? 'var(--gd-color-primary)' : `var(--gd-group-icon-${color})`
}

export function decodeGroupIcon(value?: string | null): { key: GroupIconKey | null; color: DisplayColor; component: Component } {
  if (value && isGroupIconKey(value)) return { key: value, color: 'theme', component: ICONS[value].component }
  const separator = value?.lastIndexOf('-') ?? -1
  if (value && separator > 0) {
    const key = value.slice(0, separator)
    const suffix = value.slice(separator + 1)
    const color = suffix === 'pink' ? suffix : GROUP_ICON_COLORS.find(item => item === suffix)
    if (color && key === 'folder') return { key: null, color, component: DEFAULT_GROUP_ICON }
    if (color && isGroupIconKey(key)) return { key, color, component: ICONS[key].component }
  }
  return { key: null, color: 'theme', component: DEFAULT_GROUP_ICON }
}

export function resolveGroupIcon(icon?: string | null): Component {
  return decodeGroupIcon(icon).component
}
