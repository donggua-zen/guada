<!-- 知识库左栏：目录树（文件夹 + 文件，按目录懒加载） -->
<template>
  <!-- 不单独设背景：树容器与页面同底，避免树区域被刷成一块"色块"
       （右栏预览、树工具条都跟随页面背景）。 -->
  <div class="flex flex-col h-full min-h-0">
    <!-- 工具条：刷新 / 折叠 ······ 搜索 / 条目数 / 添加资料（下拉：新建文件夹 · 上传文件 · 上传文件夹）。
         "新建"与"上传"都是落点在选中目录的动作，收进同一个下拉，工具条只留导航类操作。 -->
    <div class="shrink-0 flex items-center gap-0.5 h-[43px] px-2 border-b border-(--gd-color-border) dark:border-[#2e3035]">
      <button type="button" class="tree-tool-btn" v-tooltip="t('knowledge.tree.refresh')" @click="handleRefresh">
        <ArrowSync16Regular class="size-4" :class="{ 'animate-spin': refreshing }" />
      </button>
      <button
        v-if="hasExpanded"
        type="button"
        class="tree-tool-btn"
        v-tooltip="t('knowledge.tree.collapseAll')"
        @click="collapseAll"
      >
        <ChevronUpDown16Regular class="size-4" />
      </button>
      <span class="flex-1 min-w-0" />
      <button type="button" class="tree-tool-btn" v-tooltip="t('knowledge.page.tabSearch')" @click="emit('search')">
        <Search16Regular class="size-4" />
      </button>
      <span class="truncate text-[11px] text-(--gd-color-text-disabled)">{{ t('knowledge.tree.itemCount', { count: store.treeData.length }) }}</span>

      <!-- 调试：往树里插入各状态样例。默认隐藏——仅 dev 且 URL 带 ?kbDebug 才出现，
           避免日常开发里一直占着工具条位置。 -->
      <button
        v-if="debugButtonVisible"
        type="button"
        class="tree-tool-btn"
        :class="{ 'is-active': debugStatesOn }"
        v-tooltip="debugStatesOn ? '调试：移除状态样例' : '调试：插入状态样例'"
        @click="toggleDebugStates"
      >
        <Bug16Regular class="size-4" />
      </button>

      <!-- 添加资料：icon + 文字，右对齐。用 GdButton（default + small），
           与右侧预览头的「重新处理」同一套按钮样式。 -->
      <DropdownMenu class="ml-1 shrink-0" @command="handleAddCommand">
        <GdButton size="small">
          <template #icon><ArrowUpload16Regular class="size-4" /></template>
          {{ t('knowledge.upload.addMaterials') }}
          <ChevronDown16Regular class="size-3 ml-0.5" />
        </GdButton>
        <template #dropdown>
          <DropdownMenuItem command="file" class="gap-2">
            <DocumentAdd16Regular class="size-4 shrink-0 text-(--gd-color-text-gray)" />
            <span>{{ t('knowledge.upload.uploadFile') }}</span>
          </DropdownMenuItem>
          <DropdownMenuItem command="folder" class="gap-2">
            <FolderArrowUp16Regular class="size-4 shrink-0 text-(--gd-color-text-gray)" />
            <span>{{ t('knowledge.upload.uploadFolder') }}</span>
          </DropdownMenuItem>
          <DropdownMenuItem command="new-folder" class="gap-2">
            <FolderAdd16Regular class="size-4 shrink-0 text-(--gd-color-text-gray)" />
            <span>{{ t('knowledge.upload.newFolder') }}</span>
          </DropdownMenuItem>
        </template>
      </DropdownMenu>
    </div>

    <!-- 树本体（虚拟滚动 + 固定 26px 行高）。
         顶部留 4px：首行紧贴工具条分隔线时，选中高亮的圆角会显得被切掉一块。 -->
    <div class="flex-1 min-h-0 pt-1">
      <TreeView
        class="h-full"
        :rows="store.rows"
        :selected-key="store.selectedNodeId"
        :collapsed-keys="collapsedKeys"
        @toggle="handleToggle"
        @select="handleSelect"
        @contextmenu="handleContextMenu"
      >
      <template #row="{ row }">
        <!-- 提示行（空目录 / 截断）：不可交互 -->
        <span v-if="kindOf(row) === 'empty'" class="tree-hint">{{ t('knowledge.tree.folderEmpty') }}</span>
        <span v-else-if="kindOf(row) === 'truncated'" class="tree-hint tree-hint--warn">
          {{ t('knowledge.tree.truncated', { limit: limitOf(row) }) }}
        </span>

        <template v-else>
          <!-- 行内容包裹层：只靠它做 hover 追踪。
               CSS `:hover` 在 scoped + 跨组件槽位下不可靠（.tree-view-row 属于 TreeView 的 scope），
               实测规则不生效，所以用 mouseenter 显式记录当前行。 -->
          <span
            class="tree-row-content"
            @mouseenter="hoveredRowKey = String(row.key)"
            @mouseleave="hoveredRowKey = null"
          >
          <span class="tree-node-icon">
            <FolderIcon v-if="row.isDir" :size="16" />
            <img v-else :src="getFileIconByExt(extOf(row))" width="16" height="16" alt="" />
          </span>
          <span class="tree-node-label">{{ nameOf(row) }}</span>

          <!-- 处理中的目录：行尾小 spinner（hover 时让位给 more） -->
          <ArrowSync12Regular
            v-if="row.isDir && store.loadingIds.has(row.key)"
            class="tree-row-status size-3 shrink-0 animate-spin text-(--gd-color-text-disabled)"
          />

          <!-- 文件状态：只在需要时出现，26px 行高放不下更复杂的东西 -->
          <template v-else-if="!row.isDir && statusOf(row)">
            <span
              class="tree-node-status tree-row-status"
              :class="[`tree-node-status--${statusOf(row)!.kind}`, { 'is-hidden': hoveredRowKey === String(row.key) }]"
              v-tooltip="statusOf(row)!.title"
            >
              <ArrowSync12Regular v-if="statusOf(row)!.kind === 'processing'" class="size-3 animate-spin" />
              <Warning12Regular v-else-if="statusOf(row)!.kind === 'failed'" class="size-3" />
              <Circle12Filled v-else class="size-2.5" />
              <span v-if="statusOf(row)!.label" class="ml-0.5 text-[10px]">{{ statusOf(row)!.label }}</span>
            </span>
          </template>

          <!-- hover 时出现的「更多」：点击弹出与右键同一份菜单（同对话侧边栏的 more）
               行高固定 26px，所以点击区锁 20px，不做 24px（会撑高行）。 -->
          <button
            type="button"
            class="tree-row-more"
            :class="{ 'is-visible': hoveredRowKey === String(row.key) }"
            v-tooltip="t('knowledge.tree.more')"
            :data-row-key="row.key"
            @click.stop="handleMoreClick($event, row)"
          >
            <MoreHorizontal16Filled class="size-3.5" />
          </button>
          </span>
        </template>
      </template>

      <template #empty>
        <div class="py-10 text-center text-xs text-(--gd-color-text-disabled)">
          {{ store.rootLoading ? t('knowledge.tree.loading') : t('knowledge.tree.empty') }}
        </div>
      </template>
      </TreeView>
    </div>

    <!-- 右键菜单 -->
    <ContextMenu
      :visible="ctx.visible"
      :x="ctx.x"
      :y="ctx.y"
      :items="ctxItems"
      @close="closeCtx"
    />

    <!-- 移动对话框：目标文件夹选择（复用 GdTree 只读树） -->
    <GdDialog v-model="showMove" :title="t('knowledge.tree.moveTitle')" size="sm">
      <div class="move-tree">
        <button
          type="button"
          class="move-root-row"
          :class="{ 'is-active': moveTargetId === null }"
          @click="moveTargetId = null"
        >
          <FolderOpen16Regular class="size-4" />
          <span>{{ t('knowledge.tree.rootDir') }}</span>
        </button>
        <GdTree
          :data="moveTreeData"
          label-key="displayName"
          :selected="moveTargetId || ''"
          @node-click="handleMoveSelect"
        />
        <p v-if="moveTreeTruncated" class="mt-2 text-xs text-(--gd-color-text-disabled)">
          {{ t('knowledge.tree.moveTooManyFolders') }}
        </p>
      </div>
      <template #footer>
        <div class="flex justify-end gap-2">
          <GdButton @click="showMove = false">{{ t('common.cancel') }}</GdButton>
          <GdButton type="primary" :loading="moving" @click="confirmMove">{{ t('common.confirm') }}</GdButton>
        </div>
      </template>
    </GdDialog>

    <!-- 属性：右键 / 行尾「更多」→ 属性 -->
    <KBNodePropertiesDialog v-model="showProperties" :node="propertiesNode" />
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { getErrorMessage } from '@/utils/errorMessage'
import {
  ArrowSync12Regular,
  ArrowSync16Regular,
  ArrowUpload16Regular,
  Bug16Regular,
  ChevronDown16Regular,
  ChevronUpDown16Regular,
  Circle12Filled,
  Delete16Regular,
  DocumentAdd16Regular,
  Edit16Regular,
  Folder16Regular,
  FolderAdd16Regular,
  FolderArrowUp16Regular,
  FolderOpen16Regular,
  Info16Regular,
  Location16Regular,
  MoreHorizontal16Filled,
  Search16Regular,
  Warning12Regular,
} from '@vicons/fluent'
import DropdownMenu from '@/components/ui/DropdownMenu.vue'
import DropdownMenuItem from '@/components/ui/DropdownMenuItem.vue'
import TreeView, { type TreeViewRow } from '@/components/ui/TreeView.vue'
import ContextMenu, { type ContextMenuItem } from '@/components/ui/ContextMenu.vue'
import GdButton from '@/components/ui/GdButton.vue'
import GdDialog from '@/components/ui/GdDialog.vue'
import GdTree from '@/components/ui/GdTree.vue'
import FolderIcon from '@/components/ui/FolderIcon.vue'
import KBNodePropertiesDialog from './KBNodePropertiesDialog.vue'
import { toast } from '@/components/ui/toastService'
import { getFileIconByExt } from '@/composables/useFileIcon'
import { usePopup } from '@/composables/usePopup'
import { apiService } from '@/services/ApiService'
import { useKbTreeStore, type KbTreeNode, type KbTreeRow } from '@/stores/kbTree'
import type { KBFile } from '@/stores/knowledgeBase'

/**
 * 知识库目录树面板
 *
 * 交互约定（与工作目录区一致）：
 * - 目录单击 = 展开/折叠（首次展开触发懒加载）
 * - 文件单击 = 选中（右栏预览由 KBPreviewPanel 监听选中态驱动）
 * - 右键 = 上下文操作；删除/重新处理交给页面（页面要过模型配置门禁与确认框）
 */
const props = defineProps<{ kbId: string }>()
const emit = defineEmits<{
  retry: [fileId: string]
  delete: [nodeId: string]
  /** 上传到指定目录（右键菜单"上传到此处"） */
  'upload-to': [folderId: string | null]
  /** 打开文件选择器（上传落点仍按"选中目录"算） */
  'upload-file': []
  /** 打开文件夹选择器 */
  'upload-folder': []
  /** 打开检索弹窗 */
  search: []
  'file-open': [nodeId: string]
}>()

const { t } = useI18n()
const popup = usePopup()
const store = useKbTreeStore()

const refreshing = ref(false)
const moving = ref(false)
/** 当前 hover 的行 key（行尾 more 与状态标记互换用） */
const hoveredRowKey = ref<string | null>(null)

// ── 调试：状态样例注入 ──
/**
 * 调试按钮可见性。默认**隐藏**（工具条只留正式功能）：
 * - 仅开发构建（`import.meta.env.DEV`）才可能显示；
 * - 还要求 URL 带 `?kbDebug` 显式开启（`/knowledge-base?kbDebug=1`）。
 */
const debugButtonVisible =
  import.meta.env.DEV &&
  typeof window !== 'undefined' &&
  new URLSearchParams(window.location.search).has('kbDebug')
const debugStatesOn = ref(false)

/**
 * 往树根插入/移除各状态样例。
 *
 * 直接改 `store.treeData`：根层是普通数组，插在前面就能立刻看到；
 * 刷新目录会把样例冲掉，重新点一次即可。
 */
async function toggleDebugStates(): Promise<void> {
  debugStatesOn.value = !debugStatesOn.value
  // 动态 import：样例模块只在真用到时加载（正常构建里不会被静态打进主包）
  const { buildStatusFixtureNodes, DEBUG_NODE_PREFIX } = await import(
    './debug-status-fixtures'
  )
  const real = store.treeData.filter((n) => !n.id.startsWith(DEBUG_NODE_PREFIX))
  store.treeData = debugStatesOn.value
    ? [...buildStatusFixtureNodes(), ...real]
    : real
}

// ── 树状态 ──
const collapsedKeys = computed(() => {
  const set = new Set<string>()
  const walk = (nodes: KbTreeNode[]): void => {
    for (const node of nodes) {
      if (!node.file.isDirectory) continue
      if (!store.expandedIds.has(node.id)) set.add(node.id)
      if (node.loaded) walk(node.children)
    }
  }
  walk(store.treeData)
  return set
})

const hasExpanded = computed(() => store.expandedIds.size > 0)

function extOf(row: TreeViewRow): string {
  return asRow(row).node?.file.fileExtension ?? ''
}

function nameOf(row: TreeViewRow): string {
  return asRow(row).name ?? ''
}

function kindOf(row: TreeViewRow): KbTreeRow['kind'] {
  return asRow(row).kind
}

function limitOf(row: TreeViewRow): number | undefined {
  return asRow(row).limit
}

function nodeOf(row: TreeViewRow): KbTreeNode | null {
  return asRow(row).node ?? null
}

/**
 * `TreeView` 的行类型是它自己的窄契约（只有 key/depth/isDir…），
 * 本面板的行是这个契约的超集（多了 name/path/node/kind）。事件参数按窄类型收，
 * 在这里收窄一次，避免把 `any` 扩散到模板与处理函数里。
 */
function asRow(row: TreeViewRow): KbTreeRow {
  return row as unknown as KbTreeRow
}

interface StatusMark {
  kind: 'processing' | 'failed' | 'pending' | 'outdated'
  label?: string
  title: string
}

function statusOf(row: TreeViewRow): StatusMark | null {
  const file = asRow(row).node?.file
  if (!file) return null
  const status = file.processingStatus
  if (status === 'processing') {
    return {
      kind: 'processing',
      label: `${file.progressPercentage || 0}%`,
      title: file.currentStep || t('knowledge.status.processing'),
    }
  }
  if (status === 'pending' || status === 'queued' || status === 'uploading') {
    return { kind: 'pending', title: t('knowledge.status.pending') }
  }
  if (status === 'failed') {
    return { kind: 'failed', title: file.errorMessage || t('knowledge.status.failed') }
  }
  if (file.chunkStrategyOutdated) {
    return { kind: 'outdated', title: t('knowledge.file.outdatedChunkStrategy') }
  }
  return null
}

// ── 树交互 ──
function handleToggle(row: TreeViewRow, expanded: boolean): void {
  const node = nodeOf(row)
  if (!node) return
  // 展开/折叠的同时把该目录设为选中：上传/新建文件夹的落点就是"当前选中的目录"，
  // 只展开不选中会让"上传到哪"始终停在根目录，与用户预期不符。
  if (node.file.isDirectory) store.select(node)
  void store.toggle(node, expanded)
}

function handleSelect(row: TreeViewRow): void {
  const node = nodeOf(row)
  if (!node || node.file.isDirectory) return
  store.select(node)
  emit('file-open', node.id)
}

/** 「添加资料」下拉：新建文件夹 / 上传文件 / 上传文件夹（下拉项用 command，菜单会自己收起） */
function handleAddCommand(command: string): void {
  if (command === 'new-folder') void handleCreateFolder(null)
  else if (command === 'folder') emit('upload-folder')
  else if (command === 'file') emit('upload-file')
}

function collapseAll(): void {
  for (const id of [...store.expandedIds]) {
    const node = store.findNode(id)
    if (node) void store.toggle(node, false)
  }
}

async function handleRefresh(): Promise<void> {
  refreshing.value = true
  try {
    await store.refreshAll()
  } finally {
    refreshing.value = false
  }
}

// ── 右键菜单 ──
const ctx = ref<{ visible: boolean; x: number; y: number; node: KbTreeNode | null }>({
  visible: false,
  x: 0,
  y: 0,
  node: null,
})

function closeCtx(): void {
  ctx.value = { ...ctx.value, visible: false, node: null }
}

function handleContextMenu(event: MouseEvent, row: TreeViewRow): void {
  // 提示行（空目录/截断）不提供操作
  const kind = kindOf(row)
  if (kind === 'empty' || kind === 'truncated') return
  openNodeMenu(nodeOf(row), event.clientX, event.clientY)
}

/** 右键与行尾「更多」共用：定位到给定坐标打开同一份菜单 */
function openNodeMenu(node: KbTreeNode | null, x: number, y: number): void {
  ctx.value = { visible: true, x, y, node }
}

/**
 * 行尾「更多」按钮：菜单锚在按钮**左下角**（与对话侧边栏的 more 一致，
 * 菜单从触发点向下展开，不会盖住行本身）。
 */
function handleMoreClick(event: MouseEvent, row: TreeViewRow): void {
  const kind = kindOf(row)
  if (kind === 'empty' || kind === 'truncated') return
  const target = event.currentTarget as HTMLElement | null
  const rect = target?.getBoundingClientRect()
  openNodeMenu(nodeOf(row), Math.round(rect?.left ?? event.clientX), Math.round(rect?.bottom ?? event.clientY))
}

const ctxItems = computed<ContextMenuItem[]>(() => {
  const node = ctx.value.node
  const items: ContextMenuItem[] = []

  if (!node) {
    items.push(
      {
        label: t('knowledge.tree.newFolder'),
        icon: FolderAdd16Regular,
        onClick: () => void handleCreateFolder(null),
      },
      {
        label: t('knowledge.upload.uploadFile'),
        icon: ArrowUpload16Regular,
        onClick: () => emit('upload-to', null),
      },
      {
        label: t('knowledge.tree.refresh'),
        icon: ArrowSync16Regular,
        divider: true,
        onClick: () => void handleRefresh(),
      },
    )
    return items
  }

  if (node.file.isDirectory) {
    items.push(
      {
        label: t('knowledge.tree.newSubfolder'),
        icon: FolderAdd16Regular,
        onClick: () => void handleCreateFolder(node),
      },
      {
        label: t('knowledge.tree.uploadHere'),
        icon: ArrowUpload16Regular,
        onClick: () => emit('upload-to', node.id),
      },
      {
        label: t('knowledge.tree.rename'),
        icon: Edit16Regular,
        divider: true,
        onClick: () => void handleRename(node),
      },
      {
        label: t('knowledge.tree.moveTo'),
        icon: Location16Regular,
        onClick: () => void openMoveDialog(node),
      },
      {
        label: t('knowledge.tree.refreshHere'),
        icon: ArrowSync16Regular,
        divider: true,
        onClick: () => void store.refreshLevel(node),
      },
      {
        label: t('knowledge.props.menu'),
        icon: Info16Regular,
        onClick: () => openProperties(node),
      },
      {
        label: t('common.delete'),
        icon: Delete16Regular,
        divider: true,
        onClick: () => emit('delete', node.id),
      },
    )
    return items
  }

  items.push(
    {
      label: t('knowledge.preview.open'),
      icon: Folder16Regular,
      onClick: () => {
        store.select(node)
        emit('file-open', node.id)
      },
    },
    {
      label: t('knowledge.tree.rename'),
      icon: Edit16Regular,
      divider: true,
      onClick: () => void handleRename(node),
    },
    {
      label: t('knowledge.tree.moveTo'),
      icon: Location16Regular,
      onClick: () => void openMoveDialog(node),
    },
    {
      label: t('knowledge.tree.retry'),
      icon: ArrowSync16Regular,
      divider: true,
      onClick: () => emit('retry', node.id),
    },
    {
      label: t('knowledge.props.menu'),
      icon: Info16Regular,
      onClick: () => openProperties(node),
    },
    {
      label: t('common.delete'),
      icon: Delete16Regular,
      divider: true,
      onClick: () => emit('delete', node.id),
    },
  )
  return items
})

// ── 属性弹窗 ──
const showProperties = ref(false)
const propertiesNode = ref<KbTreeNode | null>(null)

/** 右键/更多 → 属性：读的是树里当前节点（状态是实时的，不额外请求） */
function openProperties(node: KbTreeNode): void {
  propertiesNode.value = node
  showProperties.value = true
}

// ── 名称校验（与后端 validateFileName 同规则，提前拦掉明显非法值） ──
/**
 * 改名/移动接口的**实际**返回形状。
 *
 * 后端直接返回结果对象（`{id, displayName, relativePath, parentFolderId}`），
 * 而前端 api 模块把它声明成了 `{success, message, data}`；"已在目标位置"的早退分支
 * 又确实返回后者。两种都收，取 `payload` 时优先 `data`。
 */
interface MutationResult {
  id?: string
  displayName?: string
  relativePath?: string
  parentFolderId?: string | null
  data?: { displayName?: string; relativePath?: string; parentFolderId?: string | null }
}

const INVALID_CHARS = /[\\/:*?"<>|\x00-\x1f\x7f]/
const RESERVED_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i

function validateName(name: string): string | null {
  const value = name.trim()
  if (!value) return t('knowledge.tree.nameEmpty')
  if (value.length > 255) return t('knowledge.tree.nameTooLong')
  if (INVALID_CHARS.test(value)) return t('knowledge.tree.nameInvalidChars')
  if (RESERVED_NAMES.test(value)) return t('knowledge.tree.nameReserved', { name: value })
  if (/^[.\s]|[.\s]$/.test(value)) return t('knowledge.tree.nameStartEnd')
  return null
}

// ── 新建文件夹 ──
async function handleCreateFolder(parent: KbTreeNode | null): Promise<void> {
  const name = await popup.prompt(t('knowledge.tree.newFolderTitle'), {
    placeholder: t('knowledge.tree.newFolderPlaceholder'),
    required: true,
    validation: validateName,
  })
  if (name === null) return

  const parentId = parent?.id ?? null
  try {
    const created = (await apiService.createKBFolder(props.kbId, name.trim(), parentId)) as unknown as {
      id?: string
      displayName?: string
      relativePath?: string
      parentFolderId?: string | null
    }
    const folderName = created?.displayName ?? name.trim()
    // 后端返回瘦对象（id/displayName/relativePath/parentFolderId/isDirectory），补齐成列表行形态
    const folderFile: KBFile = {
      id: String(created?.id ?? ''),
      knowledgeBaseId: props.kbId,
      fileName: folderName,
      displayName: folderName,
      fileSize: 0,
      fileType: 'directory',
      fileExtension: '',
      contentHash: '',
      relativePath: created?.relativePath ?? (parent?.file.relativePath ? `${parent.file.relativePath}/${folderName}` : folderName),
      parentFolderId: created?.parentFolderId ?? parentId,
      isDirectory: true,
      processingStatus: 'completed',
      progressPercentage: 100,
      currentStep: null,
      errorMessage: null,
      totalChunks: 0,
      totalTokens: 0,
      uploadedAt: new Date().toISOString(),
      processedAt: null,
    }
    store.insertNodes(parentId, [folderFile])
    // 目标目录没展开时，插入会被忽略——这里顺手展开它，让新文件夹可见
    if (parent && !store.expandedIds.has(parent.id)) await store.toggle(parent, true)
    toast.success(t('knowledge.upload.folderCreateSuccess'))
  } catch (error) {
    toast.error(getErrorMessage(error) || t('knowledge.upload.folderCreateFailed'))
  }
}

// ── 重命名 ──
async function handleRename(node: KbTreeNode): Promise<void> {
  const name = await popup.prompt(t('knowledge.tree.renameTitle'), {
    defaultValue: node.file.displayName,
    placeholder: t('knowledge.tree.newNamePlaceholder'),
    required: true,
    validation: validateName,
  })
  if (name === null || name.trim() === node.file.displayName) return

  try {
    const result = (await apiService.renameKBFile(props.kbId, node.id, name.trim())) as unknown as MutationResult
    const payload = result?.data ?? result
    store.patchNode(node.id, {
      displayName: payload?.displayName ?? name.trim(),
      relativePath: payload?.relativePath ?? node.file.relativePath,
    })
    // 目录改名会级联改写后代 relative_path（服务端单条 UPDATE）：重拉该层，子项路径才不会陈旧
    if (node.file.isDirectory && node.loaded) await store.refreshLevel(node)
    toast.success(t('knowledge.tree.renameSuccess'))
  } catch (error) {
    toast.error(getErrorMessage(error) || t('knowledge.tree.renameFailed'))
  }
}

// ── 移动 ──
const showMove = ref(false)
const moveNode = ref<KbTreeNode | null>(null)
const moveTargetId = ref<string | null>(null)
const moveTreeData = ref<FolderNode[]>([])
const moveTreeTruncated = ref(false)

/** 列表接口的行（只用到建树需要的几列） */
interface FolderRow {
  id?: unknown
  displayName?: unknown
  isDirectory?: unknown
  parentFolderId?: unknown
}

async function openMoveDialog(node: KbTreeNode): Promise<void> {
  moveNode.value = node
  moveTargetId.value = node.file.parentFolderId ?? null
  moveTreeTruncated.value = false
  try {
    // 目录选择器沿用"全量拉一页目录再拼树"（与后端 by-parent 逐层拉相比只需 1 次请求）
    const response = (await apiService.fetchKBFiles(props.kbId, 0, 1000)) as unknown as {
      items?: FolderRow[]
      total?: number
    } | null
    const all = response?.items ?? []
    const folders = all.filter((item) => item.isDirectory === true)
    moveTreeTruncated.value = (response?.total ?? 0) > all.length
    // 不能移到自己或自己的后代里（后端会拒，这里先剪掉避免点到必然失败的目标）
    const banned = collectSubtreeIds(node)
    moveTreeData.value = buildFolderTree(
      folders.filter((folder) => !banned.has(String(folder.id))),
    )
    showMove.value = true
  } catch (error) {
    toast.error(getErrorMessage(error) || t('knowledge.tree.moveFailed'))
  }
}

function collectSubtreeIds(node: KbTreeNode): Set<string> {
  const set = new Set<string>([node.id])
  const walk = (n: KbTreeNode): void => {
    for (const child of n.children) {
      set.add(child.id)
      if (child.loaded) walk(child)
    }
  }
  walk(node)
  return set
}

interface FolderNode {
  id: string
  displayName: string
  children: FolderNode[]
}

function buildFolderTree(folders: FolderRow[]): FolderNode[] {
  const map = new Map<string, FolderNode>()
  const roots: FolderNode[] = []
  for (const folder of folders) {
    map.set(String(folder.id), {
      id: String(folder.id),
      displayName: String(folder.displayName ?? ''),
      children: [],
    })
  }
  for (const folder of folders) {
    const node = map.get(String(folder.id))!
    const parentId = folder.parentFolderId ? String(folder.parentFolderId) : null
    if (parentId && map.has(parentId)) map.get(parentId)!.children.push(node)
    else roots.push(node)
  }
  return roots
}

/** GdTree 的 node-click 回调载荷（只保证有 id） */
function handleMoveSelect(data: unknown): void {
  const id = (data as { id?: unknown } | null)?.id
  if (id !== undefined && id !== null) moveTargetId.value = String(id)
}

async function confirmMove(): Promise<void> {
  const node = moveNode.value
  if (!node) return
  if ((node.file.parentFolderId ?? null) === moveTargetId.value) {
    showMove.value = false
    return
  }
  moving.value = true
  try {
    const result = (await apiService.moveKBFile(props.kbId, node.id, moveTargetId.value)) as unknown as MutationResult
    const payload = result?.data ?? result
    // 从原位置摘掉，再按"目标层是否已加载"决定插入
    const oldParentId = node.file.parentFolderId ?? null
    store.removeNode(node.id)
    const movedFile: KBFile = {
      ...node.file,
      parentFolderId: moveTargetId.value,
      relativePath: payload?.relativePath ?? node.file.relativePath,
    }
    store.insertNodes(moveTargetId.value, [movedFile])
    // 目标层已加载过才会真的插入；否则展开时会重新拉
    if (oldParentId && store.findNode(oldParentId)?.loaded) {
      await store.refreshLevel(store.findNode(oldParentId)!)
    }
    toast.success(t('knowledge.tree.moveSuccess'))
    showMove.value = false
  } catch (error) {
    toast.error(getErrorMessage(error) || t('knowledge.tree.moveFailed'))
  } finally {
    moving.value = false
  }
}
</script>

<style scoped>
.tree-tool-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  border: none;
  background: transparent;
  border-radius: 5px;
  color: var(--gd-color-text-gray);
  cursor: pointer;
  transition: background 0.15s, color 0.15s;
}

.tree-tool-btn:hover {
  background: var(--gd-color-sidebar-bg-hover);
  color: var(--gd-color-text);
}

/* 行高固定 26px（与 TreeView 的 ROW_HEIGHT 契约一致）：名称必须单行不折 */
.tree-node-icon {
  display: inline-flex;
  align-items: center;
  margin-right: 4px;
  flex-shrink: 0;
  color: var(--gd-color-text-gray);
}

.tree-node-label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.tree-node-status {
  display: inline-flex;
  align-items: center;
  margin-left: auto;
  padding-left: 6px;
  flex-shrink: 0;
}

/* 行尾「更多」：与状态标记同一个位置互换（同对话侧边栏的 时间 ↔ more）。
   默认不占位，行 hover 时状态让位、按钮出现；点击区锁 20px 以免撑破 26px 行高。 */
.tree-row-more {
  display: none;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  margin-left: auto;
  padding: 0;
  border: none;
  border-radius: 4px;
  background: transparent;
  color: var(--gd-color-text-gray);
  cursor: pointer;
  flex-shrink: 0;
  transition: background 0.15s, color 0.15s;
}

.tree-row-more:hover {
  background: var(--gd-color-sidebar-bg-hover);
  color: var(--gd-color-text);
}

/* 行内容层：撑满行内剩余宽度（hover 判定范围 = 图标到行尾） */
.tree-row-content {
  display: flex;
  align-items: center;
  flex: 1;
  min-width: 0;
}

.tree-node-label {
  flex: 1;
  min-width: 0;
}

/* hover 时：状态隐藏、more 显示（触屏没有 hover，状态常显，菜单走长按/右键） */
.tree-row-status.is-hidden {
  display: none;
}

.tree-row-more.is-visible {
  display: inline-flex;
}

.tree-node-status--processing {
  color: var(--gd-color-primary);
}

.tree-node-status--pending {
  color: var(--gd-color-text-disabled);
}

.tree-node-status--failed {
  color: var(--gd-color-error, #d03050);
}

.tree-node-status--outdated {
  color: var(--gd-color-warning, #f0a020);
}

.tree-hint {
  color: var(--gd-color-text-disabled);
  font-style: italic;
  white-space: nowrap;
}

.tree-hint--warn {
  color: var(--gd-color-warning, #f0a020);
  font-style: normal;
}

.move-tree {
  max-height: 320px;
  overflow-y: auto;
}

.move-root-row {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  padding: 4px 8px;
  border: none;
  background: transparent;
  border-radius: 5px;
  font-size: 13px;
  color: var(--gd-color-text);
  cursor: pointer;
  text-align: left;
}

.move-root-row:hover {
  background: var(--gd-color-sidebar-bg-hover);
}

.move-root-row.is-active {
  background: var(--gd-color-sidebar-bg-hover);
  font-weight: 500;
}
</style>
