<template>
  <div class="global-sidebar flex flex-col h-full sidebar-transparent-bg overflow-hidden">
    <!-- Windows 与 Web 的品牌/工具入口放回侧栏；macOS 为系统红绿灯预留左侧空间。
         Linux 仍由独立标题栏承载这些入口。 -->
    <div v-if="showTitlebar || previewing" :class="{
      'mac-sidebar-title-padding': isMac && !isFullscreen,
      'sidebar-preview-header': previewing,
      'windows-titlebar-row': previewing && isWindowsTitlebar,
    }">
      <SidebarToggleButton v-if="previewing" class="ml-3" :label="t('common.sidebar.pin')"
        @click="layoutStore.setSidebarVisible(true)" />
      <TitlebarLeftPanel v-if="showTitlebar" :hide-brand="previewing" />
    </div>
    <!-- 导航菜单 -->
    <div ref="navMenuRef" class="px-2 py-2 space-y-0.5" @contextmenu.prevent="handleNavContextMenu">
      <div v-for="item in displayedNavItems" :key="item.key" @click="handleNavClick(item.key)"
        class="nav-item flex items-center gap-1.5 px-2 py-1.5 rounded-lg cursor-pointer transition-all duration-200 ease-in-out"
        :class="currentActiveTab === item.key
          ? 'nav-item-active bg-(--gd-color-sidebar-bg-active) text-(--gd-color-sidebar-text-active)'
          : 'text-(--gd-color-text) hover:bg-(--gd-color-sidebar-bg-hover) hover:text-(--gd-color-sidebar-text-hover)'">
        <component :is="item.icon" v-bind="item.iconProps || {}" class="w-4 h-4 shrink-0" />
        <span class="text-sm font-medium flex-1 truncate">{{ item.label }}</span>
        <span v-if="item.badge" class="nav-badge" :aria-label="String(item.badge)">{{ item.badge > 99 ? '99+' : item.badge }}</span>
        <span v-if="item.shortcut"
          class="text-[10px] leading-none font-mono text-gray-400 dark:text-gray-500 select-none">
          {{ item.shortcut }}
        </span>
      </div>

      <!-- 更多：全部入口都直接显示时隐藏；未显示的入口收在这里 -->
      <div
        v-if="moreNavItems.length > 0"
        ref="moreButtonRef"
        class="nav-item flex items-center gap-1.5 px-2 py-1.5 rounded-lg cursor-pointer transition-all duration-200 ease-in-out"
        :class="isMoreActive || (morePanelVisible && !morePanelPosition)
          ? 'nav-item-active bg-(--gd-color-sidebar-bg-active) text-(--gd-color-sidebar-text-active)'
          : 'text-(--gd-color-text) hover:bg-(--gd-color-sidebar-bg-hover) hover:text-(--gd-color-sidebar-text-hover)'"
        role="button"
        tabindex="0"
        aria-haspopup="menu"
        :aria-expanded="morePanelVisible"
        @click="toggleMorePanel"
        @mouseenter="handleMoreMouseEnter"
        @mouseleave="handleMoreMouseLeave"
        @keydown.enter.prevent="toggleMorePanel"
        @keydown.space.prevent="toggleMorePanel"
      >
        <GridDots20Regular class="w-4 h-4 shrink-0" />
        <span class="text-sm font-medium flex-1 truncate">{{ t('ui.sidebar.more') }}</span>
        <span v-if="moreBadge" class="nav-badge" :aria-label="String(moreBadge)">{{ moreBadge > 99 ? '99+' : moreBadge }}</span>
      </div>
    </div>

    <SidebarNavMorePanel
      v-model:show="morePanelVisible"
      v-model:mode="morePanelMode"
      :anchor-el="moreButtonRef"
      :position="morePanelPosition"
      :items="resolvedSidebarNav.ordered"
      :more-items="moreNavItems"
      :prefs="sidebarNavStore.prefs"
      :active-key="currentActiveTab"
      @select="handleNavClick"
      @hover-enter="cancelMoreHoverClose"
      @hover-leave="scheduleMoreHoverClose"
    />

    <ContextMenu
      :visible="navContextMenu.visible"
      :x="navContextMenu.x"
      :y="navContextMenu.y"
      :items="navContextMenuItems"
      @close="closeNavContextMenu"
    />

    <!-- 分组模式切换：普通分组 / 按工作目录；右侧快捷操作默认隐藏，hover 本行时显示 -->
    <div class="px-2 pb-1 flex items-center gap-1 group/mode-row">
      <GdViewSwitch :model-value="sessionGroupStore.groupingMode" :items="groupingModeOptions"
        size="small" class="ml-2 mr-auto" @update:model-value="handleGroupingModeChange" />
      <div
        class="flex items-center gap-1 shrink-0 opacity-0 pointer-events-none transition-opacity duration-200 group-hover/mode-row:opacity-100 group-hover/mode-row:pointer-events-auto">
        <!-- 全部展开 / 全部收起 -->
        <div v-tooltip:bottom="toggleAllGroupsTooltip" class="session-action-trigger hover:bg-(--gd-color-sidebar-bg-hover)" @click="toggleAllGroups">
            <span class="w-4 h-4"><ArrowMinimize16Regular v-if="allGroupsExpanded" />
              <ArrowMaximize16Regular v-else /></span>
          </div>
        <!-- 新建分组 / 项目 -->
        <div v-tooltip:bottom="createGroupTooltip" class="session-action-trigger hover:bg-(--gd-color-sidebar-bg-hover)"
            @click="handleCreateGroupShortcut">
            
              <FolderAdd16Regular class="w-4 h-4"  />
            
          </div>
      </div>
    </div>

    <!-- 会话列表区域 -->
    <div class="flex-1 overflow-hidden py-1">
      <ScrollContainer ref="scrollContainer" class="h-full max-h-full">
        <!-- 按分组展示会话 -->
        <div v-for="group in displayGroups" :key="group.id" class="mb-1">
          <!-- 分组标题栏 -->
          <div
            class="group-header flex items-center justify-between pl-1.5 pr-1 py-1 ml-0 mr-0.5 rounded-md cursor-pointer transition-colors duration-200 select-none group"
            :class="{ 'is-dragging': dragSourceGroupId === group.id, 'is-drop-target': dragOverGroupId === group.id && dragSourceGroupId !== group.id }"
            :draggable="isGroupDraggable(group)"
            @dragstart="onGroupDragStart($event, group)" @dragover.prevent="onGroupDragOver($event, group)"
            @drop.prevent="onGroupDrop($event, group)" @dragend="onGroupDragEnd"
            @click="toggleGroupExpand(group.id)">
            <div class="flex items-center gap-1">
              <span class="relative w-4 h-4 shrink-0 flex items-center justify-center">
                <!-- 置顶分区与普通分组同一套"图标 ↔ 箭头"hover 互换约定：
                     图标常显、hover 淡出，箭头只在 hover 时出现（两者都是 absolute inset-0，
                     同时可见就会重叠） -->
                <Pin20Regular v-if="group.id === PINNED_GROUP_ID"
                  class="absolute inset-0 w-4 h-4 transition-opacity duration-200 group-hover:opacity-0 text-(--gd-color-primary)" />
                <GroupIcon v-else :icon="group.icon"
                  class="absolute inset-0 w-4 h-4 transition-opacity duration-200 group-hover:opacity-0 text-(--gd-color-primary)" />
                <!-- <svg class="w-3.5 h-3.5 absolute inset-0 transition-opacity duration-200 group-hover:opacity-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <path d="M22 19a2 2 0 01-2 2H4a2 2 0 01-2-2V5a2 2 0 012-2h5l2 3h9a2 2 0 012 2z"/>
                </svg> -->
                <ChevronDown12Regular class="absolute inset-0 w-4 h-4 transition-all duration-200 opacity-0 group-hover:opacity-100"
                  :class="isGroupExpanded(group.id) ? '' : '-rotate-90'" />
              </span>
              <span v-if="group.kind === 'workspace' && group.path" v-tooltip:bottom="group.path" class="text-sm">{{ group.name }}</span>
              <span v-else class="text-sm">{{ getGroupDisplayName(group) }}</span>
            </div>
            <div
              class="flex items-center gap-1 opacity-0 pointer-events-none transition-opacity duration-200 group-hover:opacity-100 group-hover:pointer-events-auto">
              <!-- 分组操作（hover 显示省略号；置顶 / 未分组 / 虚拟「通用」桶无分组级操作） -->
              <DropdownMenu v-if="hasGroupActions(group)" @visible-change="dropdownVisible = $event"
                @command="(cmd: string) => handleGroupMenuSelect(cmd, group)">
                <div class="session-action-trigger">
                  
                    <MoreHorizontal20Filled class="w-4 h-4"  />
                  
                </div>
                <template #dropdown>
                  <!-- 目录模式：项目的编辑 / 归档 / 删除 -->
                  <template v-if="sessionGroupStore.groupingMode === 'workspace'">
                    <DropdownMenuItem command="edit-project">
                      <Edit16Regular class="w-4 h-4 mr-2 inline-block" />
                      {{ t('ui.sidebar.editProject') }}
                    </DropdownMenuItem>
                    <DropdownMenuItem command="archive-project">
                      <Archive20Regular class="w-4 h-4 mr-2 inline-block" />
                      {{ t('ui.sidebar.archiveProject') }}
                    </DropdownMenuItem>
                    <DropdownMenuItem command="delete-project">
                      <Delete20Regular class="w-4 h-4 mr-2 inline-block" />
                      {{ t('ui.sidebar.deleteProject') }}
                    </DropdownMenuItem>
                  </template>
                  <!-- 手工分组：重命名 / 归档本分组 / 删除 -->
                  <template v-else>
                    <DropdownMenuItem command="edit-group">
                      <Edit16Regular class="w-4 h-4 mr-2 inline-block" />
                      {{ t('ui.sidebar.editGroup') }}
                    </DropdownMenuItem>
                    <DropdownMenuItem command="archive-group">
                      <Archive20Regular class="w-4 h-4 mr-2 inline-block" />
                      {{ t('ui.sidebar.archiveGroup') }}
                    </DropdownMenuItem>
                    <DropdownMenuItem command="delete">
                      <Delete20Regular class="w-4 h-4 mr-2 inline-block" />
                      {{ t('ui.sidebar.delete') }}
                    </DropdownMenuItem>
                  </template>
                </template>
              </DropdownMenu>

              <!-- 新建会话按钮（hover 显示，与省略号同一套无边框/无底色样式；置顶分区无此操作） -->
              <div v-if="group.id !== PINNED_GROUP_ID" v-tooltip:bottom="t('ui.sidebar.newSessionInGroup', { name: getGroupDisplayName(group) })" class="session-action-trigger" @click.stop="openNewSession(group)">
                  
                    <CommentAdd16Regular class="w-4 h-4"  />
                  
                </div>
            </div>
          </div>

          <!-- 分组内的会话列表 -->
          <div v-show="isGroupExpanded(group.id)" class="mt-0.5 space-y-0.5">
            <!-- 分组内无会话时显示空状态 -->
            <template v-if="getGroupSessions(group.id).length === 0 && !isLoadingGroup(group.id)">
              <div class="text-center text-gray-500 py-6 text-xs">
                {{ t('ui.sidebar.noTasks') }}
              </div>
            </template>
            <template v-else>
              <div v-for="session in getGroupSessions(group.id)" :key="session.id"
                class="session-item relative flex items-center gap-[5px] py-1.5 pr-1 pl-2 ml-0 mr-0.5  rounded-md cursor-pointer transition-all duration-200 ease-in-out group"
                :class="{
                  'session-item-active': session.id === currentSessionId,
                  'session-item-inactive': session.id !== currentSessionId
                }" @click="selectSession(session)"
                @mouseenter="hoveredSessionId = session.id"
                @mouseleave="hoveredSessionId = null">
                <!-- 状态指示器：列宽 13px + gap 5px = 18px，标题起点与分组头同为 26px；
                     13px 同时是点阵盒尺寸（ThinkingStatus），保证点阵落在整数像素上 -->
                <div class="status-indicator w-[13px] h-[13px] shrink-0 flex items-center justify-center">
                  <!-- 工作中：TurnItem 同款点阵动画（currentColor 着色，沿用蓝色语义） -->
                  <ThinkingStatus v-if="getSessionWorking(session.id)" :show-text="false" class="text-blue-500" />
                  <div v-else-if="getSessionUnread(session.id) && (session.id !== currentSessionId || windowInactive)"
                    class="size-[7px] rounded-full bg-emerald-500" />
                  <div v-else class="w-1 h-1 rounded-full bg-gray-400 opacity-50" />
                </div>

                <div class="session-info flex-1 min-w-0 flex items-center">
                  <!-- 标题：尾部渐变遮罩 + 整个 item hover 时滚动显示全文 -->
                  <SessionTitle :title="session.title"
                    :scroll-active="hoveredSessionId === session.id" />
                </div>
                <!-- 状态胶囊：排队数 + 待批。当前会话且窗口活跃（可见且聚焦）时卡片/抽屉已在输入区，不重复提醒。 -->
                <div
                  v-if="(getSessionQueuedCount(session.id) > 0 || getSessionAwaiting(session.id)) && (session.id !== currentSessionId || windowInactive)"
                  class="shrink-0 flex items-center gap-1">
                  <span v-if="getSessionQueuedCount(session.id) > 0" v-tooltip:right="t('ui.sidebar.queuedTooltip', { n: getSessionQueuedCount(session.id) })"
                      class="inline-flex items-center rounded-full border border-blue-500/35 bg-blue-500/15 px-1.5 text-[11px] leading-4 text-blue-600 dark:text-blue-400">
                      {{ t('ui.sidebar.queuedCount', { n: getSessionQueuedCount(session.id) }) }}
                    </span>
                  <span v-if="getSessionAwaiting(session.id)" v-tooltip:right="getSessionAwaitingTooltip(session.id)"
                      class="inline-flex items-center rounded-full border border-amber-500/35 bg-amber-500/15 px-1.5 text-[11px] leading-4 text-amber-600 dark:text-amber-400">
                      {{ getSessionAwaitingLabel(session.id) }}
                    </span>
                </div>
                <!-- 最后活跃：内容宽度常显；hover 时与 more 在流内切换（不预留固定槽，避免空带） -->
                <span
                  class="session-time shrink-0 whitespace-nowrap text-xs leading-4 tabular-nums text-(--gd-color-text-subtle)"
                  :title="formatAbsoluteTime(session)"
                >{{ formatLastActive(session) }}</span>
                <!-- 操作菜单：与时间互斥的流内项；桌面 hover / 触屏选中行时显示 -->
                <div class="session-actions shrink-0 items-center">
                  <DropdownMenu @visible-change="dropdownVisible = $event"
                    @command="(cmd: string) => handleDropdownSelect(cmd, session)">
                    <div class="session-action-trigger">
                      
                        <MoreHorizontal20Filled class="w-4 h-4"  />
                      
                    </div>
                      <template #dropdown>
                        <DropdownMenuItem command="pin">
                          <Pin20Regular v-if="!session.pinned" class="w-4 h-4 mr-2 inline-block" />
                          <PinOff20Regular v-else class="w-4 h-4 mr-2 inline-block" />
                          {{ session.pinned ? t('ui.sidebar.unpin') : t('ui.sidebar.pin') }}
                        </DropdownMenuItem>
                        <DropdownMenuItem command="rename">
                          <Edit16Regular class="w-4 h-4 mr-2 inline-block" />
                          {{ t('ui.sidebar.rename') }}
                        </DropdownMenuItem>
                        <DropdownMenuItem v-if="sessionGroupStore.groupingMode === 'group'" command="move">
                          <Folder20Regular class="w-4 h-4 mr-2 inline-block" />
                          {{ t('ui.sidebar.moveToGroup') }}
                        </DropdownMenuItem>
                        <DropdownMenuItem command="archive">
                          <Archive20Regular class="w-4 h-4 mr-2 inline-block" />
                          {{ t('ui.sidebar.archive') }}
                        </DropdownMenuItem>
                        <DropdownMenuItem command="delete">
                          <Delete20Regular class="w-4 h-4 mr-2 inline-block" />
                          {{ t('ui.sidebar.delete') }}
                        </DropdownMenuItem>
                      </template>
                    </DropdownMenu>
                  </div>
              </div>

              <!-- 分组底部入口：置顶分区是「显示更多/更少」切换，其它分组是分页「加载更多」 -->
              <div v-if="groupHasMoreSessions(group.id) || sessionGroupStore.loadingMoreGroupId === group.id"
                class="py-1 px-5 text-left">
                <div v-if="group.id === PINNED_GROUP_ID"
                  class="text-xs text-gray-400 cursor-pointer hover:text-blue-500 transition-colors"
                  @click="togglePinnedShowAll">
                  {{ pinnedToggleLabel }}
                </div>
                <div v-else-if="sessionGroupStore.loadingMoreGroupId === group.id"
                  class="flex items-center justify-center gap-2 text-xs text-gray-500">
                  
                    <ArrowSync16Regular class="animate-spin w-3.5 h-3.5"  />
                  
                  <span>{{ t('ui.sidebar.loadingMore') }}</span>
                </div>
                <div v-else class="text-xs text-gray-400 cursor-pointer hover:text-blue-500 transition-colors"
                  @click="loadMoreForGroup(group.id)">
                  {{ t('ui.sidebar.loadMore') }}
                </div>
              </div>
            </template>
          </div>
        </div>
      </ScrollContainer>
    </div>
    <!-- 底部：头像 + 设置 -->
    <div class="px-3 py-1.5 flex items-center justify-between gap-2">
      <!-- 用户头像+名字 下拉 -->
      <DropdownMenu class="w-full min-w-0 flex-1" @visible-change="dropdownVisible = $event" @command="handleUserMenuCommand">
        <div
          class="flex items-center gap-2 p-1.5 rounded-lg cursor-pointer min-w-0 w-full hover:bg-(--gd-color-sidebar-bg-hover) transition-all duration-200">
          <Avatar class="w-7 h-7 shrink-0" type="user" :round="true" :src="authStore.user?.avatarUrl"
            :name="authStore.user?.nickname || authStore.user?.username" />
          <span class="text-sm font-medium text-(--gd-color-text) truncate min-w-0">
            {{ authStore.user?.nickname || authStore.user?.username || t('ui.sidebar.defaultUserName') }}
          </span>
        </div>
        <template #dropdown>
          <DropdownMenuItem command="profile">
            <Person16Regular class="w-4 h-4 mr-2" />
            {{ t('ui.sidebar.profile') }}
          </DropdownMenuItem>
          <!-- 颜色主题：内联三态切换（滑动指示器跟随选中项） -->
          <div class="px-5 py-2 flex items-center gap-2">
            <span class="text-sm text-(--gd-color-text-gray) mr-1">{{ t('ui.sidebar.colorTheme') }}</span>
            <div ref="themeRailRef" class="relative flex items-center gap-0.5 p-0.5 rounded-md bg-(--gd-color-sidebar-bg-active)">
              <span class="theme-indicator" :style="themeIndicatorStyle" aria-hidden="true"></span>
              <button v-for="(option, i) in themeOptions" :key="option.value" :ref="el => setThemeButton(i, el)"
                @click="setTheme(option.value)"
                class="relative z-[1] px-2 py-1 rounded text-xs font-medium transition-colors duration-200 flex items-center gap-1"
                :class="themeMode === option.value
                  ? 'text-(--gd-color-text)'
                  : 'text-(--gd-color-text-gray) hover:text-(--gd-color-sidebar-text-hover)'">
                <component :is="option.icon" class="w-3.5 h-3.5" />
                {{ option.label }}
              </button>
            </div>
          </div>
          <DropdownMenuItem command="settings">
            <SettingsIcon class="w-4 h-4 mr-2" />
            {{ t('ui.sidebar.settingsCenter') }}
          </DropdownMenuItem>
          <DropdownMenuItem v-if="authStore.authRequired" command="logout" class="border-t border-(--gd-color-border)">
            <DoorArrowLeft16Regular class="w-4 h-4 mr-2" />
            {{ t('ui.sidebar.logout') }}
          </DropdownMenuItem>
        </template>
      </DropdownMenu>

      <!-- 移动访问：手机端远程控制入口（仅桌面端） -->
      <div v-if="isElectron" v-tooltip:bottom="t('ui.sidebar.mobileAccess')" @click="mobileAccessDialogVisible = true"
          class="relative flex items-center justify-center px-2.5 py-2 rounded-lg cursor-pointer transition-all duration-200 shrink-0 text-(--gd-color-text-gray) hover:bg-(--gd-color-sidebar-bg-hover) hover:text-(--gd-color-sidebar-text-hover)">
          <PhoneIcon class="w-4 h-4" />
          <span v-if="mobileAccessActive" class="absolute top-1 right-1 w-1.5 h-1.5 rounded-full bg-emerald-500"></span>
        </div>

      <!-- 设置 -->
      <div v-tooltip:bottom="t('ui.sidebar.settings')" @click="handleNavClick('setting')"
          class="flex items-center justify-center px-2.5 py-2 rounded-lg cursor-pointer transition-all duration-200 shrink-0"
          :class="currentActiveTab === 'setting'
            ? 'bg-(--gd-color-sidebar-bg-active) text-(--gd-color-sidebar-text-active)'
            : 'text-(--gd-color-text-gray) hover:bg-(--gd-color-sidebar-bg-hover) hover:text-(--gd-color-sidebar-text-hover)'">
          <SettingsIcon class="w-4 h-4" />
        </div>
    </div>
  </div>

  <!-- 移动端远程控制弹窗 -->
  <MobileAccessDialog v-model="mobileAccessDialogVisible" />

  <!-- 删除会话确认对话框 -->
  <GdDialog v-model="deleteDialogVisible" :title="t('ui.sidebar.deleteSessionTitle')" size="sm" :close-on-click-modal="false">
    <div class="space-y-4">
      <p class="text-gray-700 dark:text-gray-300">
        {{ t('ui.sidebar.deleteSessionConfirm', { title: deleteSessionData?.title }) }}
      </p>
      <div class="bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded-lg p-3">
        <p class="text-sm text-red-600 dark:text-red-400">
          {{ t('ui.sidebar.deleteWarning') }}
        </p>
      </div>
      <GdCheckbox v-model="deleteWorkspaceChecked" class="w-full">
        <div class="flex flex-col gap-1" style="white-space: normal; word-wrap: break-word; overflow-wrap: break-word;">
          <span class="font-medium">{{ t('ui.sidebar.deleteWorkspace') }}</span>
          <span class="text-xs text-gray-500 dark:text-gray-400" style="line-height: 1.5;">
            {{ t('ui.sidebar.deleteWorkspaceDesc') }}
          </span>
        </div>
      </GdCheckbox>
    </div>
    <template #footer>
      <div class="flex justify-end gap-2">
        <GdButton @click="deleteDialogVisible = false">{{ t('common.cancel') }}</GdButton>
        <GdButton type="danger" @click="confirmDeleteSession">{{ t('ui.sidebar.confirmDelete') }}</GdButton>
      </div>
    </template>
  </GdDialog>

  <!-- 移动会话到分组弹窗 -->
  <GdDialog v-model="moveGroupDialogVisible" :title="t('ui.sidebar.selectGroup')" size="xs" :close-on-click-modal="false">
    <div class="space-y-1 py-2">
      <div v-for="(g) in moveGroupOptions" :key="g.value"
        class="flex items-center gap-2 px-3 py-2.5 rounded-lg cursor-pointer transition-all duration-200 text-sm"
        :class="moveSelectedGroupId === g.value ? 'bg-(--gd-color-sidebar-bg-active) text-(--gd-color-sidebar-text-active)' : 'text-(--gd-color-text-gray) hover:bg-(--gd-color-sidebar-bg-hover) hover:text-(--gd-color-sidebar-text-hover)'"
        @click="moveSelectedGroupId = g.value">
        <GroupIcon :icon="g.icon" class="w-4 h-4 shrink-0" />
        <span>{{ g.label }}</span>
      </div>
    </div>
    <template #footer>
      <div class="flex justify-end gap-2">
        <GdButton @click="moveGroupDialogVisible = false">{{ t('common.cancel') }}</GdButton>
        <GdButton type="primary" @click="confirmMoveSession">{{ t('common.ok') }}</GdButton>
      </div>
    </template>
  </GdDialog>

  <!-- 分组 / 项目编辑弹窗（名称 + 图标；项目额外展示只读工作目录） -->
  <GroupEditDialog v-model="groupEditDialogVisible" :kind="groupEditKind" :group="groupEditGroup"
    @saved="handleGroupSaved" />

  <!-- Web 模式：新建项目的目录浏览器（Electron 走原生对话框，不渲染） -->
  <DirectoryBrowserDialog v-if="!isElectronEnv" v-model="projectBrowserVisible"
    :title="t('ui.sidebar.createProjectTitle')" @select="handleProjectBrowserSelect" />
</template>

<script setup lang="ts">
import { getApiErrorStatus, getErrorMessage } from '@/utils/errorMessage'
import { resolveProjectBucketId } from '@/utils/projectGroupBucket'
import { resolveGroupWorkspacePath } from '@/utils/newSessionEntry'
import { ASSISTANT_SESSION_ID, NEW_SESSION_ID, SIDEBAR_PINNED_SECTION_LIMIT, SIDEBAR_GROUP_COUNT_STORAGE_KEY } from '@/constants'
import { resolveSidebarPageSize } from '@/utils/sidebarPaging'
import { relativeTimeParts } from '@/utils/relativeTime'
import { ref, computed, watch, onMounted, onBeforeUnmount, nextTick, markRaw, type ComponentPublicInstance } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRouter, useRoute } from 'vue-router'
import { useStorage } from '@vueuse/core'
import { useAuthStore } from '../stores/auth'
import { useLayoutStore } from '../stores/layout'
import { useSessionStore } from '../stores/session'
import { useWorkflowRunsStore } from '../stores/workflowRuns'
import { useSessionGroupStore, GENERAL_PROJECT_GROUP_ID } from '../stores/sessionGroup'
import { useWorkspaceStore } from '../stores/workspace'
import { usePluginSlots } from '../stores/pluginSlots'
import { useSidebarNavStore } from '../stores/sidebarNav'
import { UNGROUPED_ID } from '../stores/session'
import { useTheme, type ThemeMode } from '../composables/useTheme'
import { useSidebarNavItems } from '../composables/useSidebarNavItems'
import { isMobileDevice } from '../composables/useDevice'
import { usePopup } from '../composables/usePopup'
import { toast } from '@/components/ui/toastService';
import { resolveSidebarNav } from '@/utils/sidebarNav'
import { useFullscreen } from '../composables/useFullscreen'
import { Avatar, ScrollContainer } from './ui'
import GdViewSwitch from './ui/GdViewSwitch.vue'
import ContextMenu, { type ContextMenuItem } from '@/components/ui/ContextMenu.vue'
import SessionTitle from './SessionTitle.vue'
import ThinkingStatus from './chat/ThinkingStatus.vue'
import DropdownMenu from './ui/DropdownMenu.vue'
import DropdownMenuItem from './ui/DropdownMenuItem.vue'
import GroupEditDialog from './session/GroupEditDialog.vue'
import GroupIcon from './session/GroupIcon.vue'
import SidebarNavMorePanel from './sidebar/SidebarNavMorePanel.vue'
import SidebarToggleButton from './sidebar/SidebarToggleButton.vue'
// 侧栏图标为 src/assets/icons/sidebar/*.svg；?component 让 vite-svg-loader 输出 Vue 组件，
// 保留 currentColor 继承与 class 透传（尺寸仍由使用处的 w-4.5 / w-4 决定）。
import PhoneIcon from '@/assets/icons/sidebar/phone.svg?component'
import SettingsIcon from '@/assets/icons/sidebar/settings.svg?component'
import GdDialog from '@/components/ui/GdDialog.vue'
import GdCheckbox from '@/components/ui/GdCheckbox.vue';
import GdButton from '@/components/ui/GdButton.vue'
import MobileAccessDialog from '@/components/MobileAccessDialog.vue'
import DirectoryBrowserDialog from '@/components/DirectoryBrowserDialog.vue'
import { apiService } from '@/services/ApiService'
import { applySidebarSnapshot, type SidebarBucketSnapshot } from '@/services/modules/sidebarSnapshot'
import { SidebarStateSync } from '@/services/modules/sidebarStateSync'
import type { Session, SessionGroup, ProjectGroup, SidebarSessionsResponse, SidebarProjectSessionsResponse } from '@/types/session'

import {
  Person16Regular,
  DoorArrowLeft16Regular,
} from '@vicons/fluent'

import {
  CommentAdd16Regular,
  FolderAdd16Regular,
  ArrowMaximize16Regular,
  ArrowMinimize16Regular,
  Edit16Regular,
  Delete20Regular,
  Folder20Regular,
  Archive20Regular,
  Pin20Regular,
  PinOff20Regular,
  ChevronDown12Regular,
  WeatherSunny20Regular,
  WeatherMoon20Filled,
  Desktop16Regular,
} from '@vicons/fluent'
import { MoreHorizontal20Filled, ArrowSync16Regular, GridDots20Regular } from '@vicons/fluent'
import TitlebarLeftPanel from './TitlebarLeftPanel.vue'
import { isWindowsTitlebar } from '@/composables/useWindowsTitlebar'

const props = defineProps<{ previewing?: boolean }>()
const emit = defineEmits<{ navigate: [] }>()

const isElectron = typeof window !== 'undefined' && window.electronAPI !== undefined
const isMac = isElectron && window.electronAPI?.platform === 'darwin'
const showTitlebar = !isElectron || isMac || isWindowsTitlebar

// 全屏（macOS 隐藏红绿灯）时取消为其预留的左侧留白
const { isFullscreen } = useFullscreen()

const router = useRouter()
const route = useRoute()
const authStore = useAuthStore()
const pluginSlots = usePluginSlots()
void pluginSlots.init()
const layoutStore = useLayoutStore()
const sidebarNavStore = useSidebarNavStore()
const { fixedItem, customizableItems } = useSidebarNavItems()
const sessionStore = useSessionStore()
const sessionGroupStore = useSessionGroupStore()
const workspaceStore = useWorkspaceStore()
// 目录模式下扩窗要把会话解析到目录桶（ProjectGroup.id / __general__），与 loadSessions
// 写入 loadedCounts 的 key 对齐；手工分组模式返回 null，store 回退到 groupId 语义。
sessionStore.setProjectBucketResolver((session) =>
  sessionGroupStore.groupingMode === 'workspace'
    ? resolveProjectBucketId(session, sessionGroupStore.projectGroups)
    : null,
)
onBeforeUnmount(() => {
  sessionStore.setProjectBucketResolver(null)
})
// 工作流 run 缓存（内联卡片/审阅标签共用）：会话删除时按会话释放
const workflowRunsStore = useWorkflowRunsStore()
const { themeMode, setTheme } = useTheme()

const { t, locale } = useI18n()

/**
 * 置顶分区虚拟分组 ID（不对应后端实体，仅用于侧边栏顶部「已置顶」分区渲染）。
 * 会话数据由 sessionStore.getPinnedSessions() 提供，与真实分组区互斥。
 */
const PINNED_GROUP_ID = '__pinned__'
/** 置顶分区折叠态（本地，不落分组 store） */
const pinnedExpanded = ref(true)
/** 置顶分区是否已「显示更多」（超过上限时才有意义） */
const pinnedShowAll = ref(false)

/**
 * 侧栏分组渲染项：手工分组、目录分组与虚拟分区共用同一套模板。
 * `kind` 只在目录模式出现（'general' = 虚拟「通用」桶）。
 */
interface SidebarGroupItem {
  id: string
  name: string
  sortOrder: number
  kind?: 'workspace' | 'general'
  path?: string | null
  pathKey?: string | null
  isOverridden?: boolean
  /** 自定义图标 key；虚拟分区为空 */
  icon?: string | null
}

/** 分组模式切换选项（默认保持「普通分组」） */
const groupingModeOptions = computed(() => [
  { label: t('ui.sidebar.groupingByGroup'), value: 'group' },
  { label: t('ui.sidebar.groupingByProject'), value: 'workspace' },
])

/** 新建快捷入口的提示文案随模式变化 */
const createGroupTooltip = computed(() =>
  sessionGroupStore.groupingMode === 'workspace'
    ? t('ui.sidebar.newProject')
    : t('ui.sidebar.newGroup'),
)

/** 是否所有分组都已展开（决定快捷按钮图标：全展开时提供「收起全部」） */
const allGroupsExpanded = computed(() =>
  displayGroups.value.every((group) => isGroupExpanded(group.id)),
)

/** 全部展开 / 全部收起快捷入口的提示文案 */
const toggleAllGroupsTooltip = computed(() =>
  allGroupsExpanded.value
    ? t('ui.sidebar.collapseAllGroups')
    : t('ui.sidebar.expandAllGroups'),
)

/**
 * 全部展开 / 全部收起：与单组折叠保持一致，
 * 收起时丢弃「加载更多」结果并把可见数量缩回首屏数量。
 */
const toggleAllGroups = (): void => {
  const expand = !allGroupsExpanded.value
  for (const group of displayGroups.value) {
    if (group.id === PINNED_GROUP_ID) {
      pinnedExpanded.value = expand
      // 收起置顶区同时丢弃「显示更多」，再展开时回到上限内的收敛状态
      if (!expand) pinnedShowAll.value = false
      continue
    }
    if (isGroupExpanded(group.id) === expand) continue
    sessionGroupStore.setExpand(group.id, expand)
    if (!expand) {
      groupCollapseEpoch.set(group.id, (groupCollapseEpoch.get(group.id) ?? 0) + 1)
      collapseGroupPagination(group.id)
    }
  }
}

/**
 * 新建分组/项目快捷入口：
 * - 普通分组模式 → 输入名称后创建手工分组
 * - 目录模式 → 选择目录并注册为项目（Web 用目录浏览器对话框，Electron 用原生选择框）
 */
const handleCreateGroupShortcut = async () => {
  if (sessionGroupStore.groupingMode === 'workspace') {
    await handleCreateProject()
  } else {
    await handleCreateManualGroup()
  }
}

const handleCreateManualGroup = async () => {
  openGroupEditDialog('group', null)
}

const isElectronEnv = typeof window !== 'undefined' && !!window.electronAPI
const projectBrowserVisible = ref(false)

const handleCreateProject = async () => {
  if (!(isElectronEnv && window.electronAPI?.selectFolder)) {
    // Web 模式：打开目录浏览器，选择结果经 handleProjectBrowserSelect 完成注册
    projectBrowserVisible.value = true
    return
  }
  let selectedPath: string | null = null
  try {
    selectedPath = await window.electronAPI.selectFolder()
  } catch (error) {
    console.error('选择目录失败:', error)
    toast.error(t('ui.sidebar.createProjectFailed'))
    return
  }
  if (!selectedPath) return
  await registerProjectGroup(selectedPath)
}

async function handleProjectBrowserSelect(path: string) {
  await registerProjectGroup(path)
}

async function registerProjectGroup(selectedPath: string) {
  const result = await sessionGroupStore.createProjectGroup(selectedPath)
  if (!result.success) {
    toast.error(getErrorMessage(result.error) || t('ui.sidebar.createProjectFailed'))
    return
  }
  toast.success(t('ui.sidebar.projectCreated'))
  await loadSessions({ mode: 'reconcile', reason: 'project-created' })
}

/** 切换模式后重新拉取（两种模式的桶 id 不重叠，共享数据源无需清空） */
const handleGroupingModeChange = async (value: string | number | boolean) => {
  const mode = value === 'workspace' ? 'workspace' : 'group'
  if (mode === sessionGroupStore.groupingMode) return
  sessionGroupStore.groupingMode = mode
  await loadSessions({ mode: 'initial', reason: 'grouping-mode' })
}

/** 分组拖拽状态（原生 HTML5 DnD，与工作区 tab 一致） */
const dragSourceGroupId = ref<string | null>(null)
const dragOverGroupId = ref<string | null>(null)

const themeOptions = computed(() => [
  { label: t('ui.sidebar.themeLight'), value: 'light' as ThemeMode, icon: markRaw(WeatherSunny20Regular) },
  { label: t('ui.sidebar.themeDark'), value: 'dark' as ThemeMode, icon: markRaw(WeatherMoon20Filled) },
  { label: t('ui.sidebar.themeSystem'), value: 'system' as ThemeMode, icon: markRaw(Desktop16Regular) },
])

// ── 颜色主题切换的滑动指示器：跟随选中项平移/改宽，切换时平滑滑过 ──
const themeRailRef = ref<HTMLElement | null>(null)
const themeButtons = ref<HTMLElement[]>([])
const themeIndicatorStyle = ref<Record<string, string>>({ opacity: '0' })

function setThemeButton(index: number, el: Element | ComponentPublicInstance | null) {
  themeButtons.value[index] = el as HTMLElement
}

function measureThemeIndicator() {
  const index = themeOptions.value.findIndex((option) => option.value === themeMode.value)
  const el = themeButtons.value[index]
  if (!el) return
  themeIndicatorStyle.value = {
    width: `${el.offsetWidth}px`,
    height: `${el.offsetHeight}px`,
    transform: `translateX(${el.offsetLeft}px)`,
    opacity: '1',
  }
}

/**
 * resize 入口：rAF 合并 + 轨道未挂载时短路。
 *
 * measureThemeIndicator 读 offsetWidth/offsetLeft，是强制同步布局；窗口缩放期间
 * resize 事件频率可高于帧率，逐事件测量等于在「读布局 → 样式变化 → 再读布局」之间
 * 反复插队。合并到每帧一次即可（用户看不出差别）。
 * 轨道是 v-if 渲染，未打开时按钮根本不存在，提前返回省掉一次必然落空的布局读。
 */
let themeIndicatorRafId: number | null = null

function scheduleMeasureThemeIndicator() {
  if (!themeRailRef.value) return
  if (themeIndicatorRafId !== null) return
  themeIndicatorRafId = requestAnimationFrame(() => {
    themeIndicatorRafId = null
    measureThemeIndicator()
  })
}

onMounted(async () => {
  await nextTick()
  measureThemeIndicator()
  window.addEventListener('resize', scheduleMeasureThemeIndicator)
})

onBeforeUnmount(() => {
  window.removeEventListener('resize', scheduleMeasureThemeIndicator)
  if (themeIndicatorRafId !== null) {
    cancelAnimationFrame(themeIndicatorRafId)
    themeIndicatorRafId = null
  }
})

watch(themeMode, async () => {
  await nextTick()
  measureThemeIndicator()
})

// 下拉菜单是 v-if 渲染：每次打开时轨道才会挂载，出现后立即测一次（否则指示器停在 opacity:0）
watch(themeRailRef, async (el) => {
  if (!el) return
  await nextTick()
  measureThemeIndicator()
})
const { prompt, confirm } = usePopup()

// 删除会话确认对话框状态
const deleteDialogVisible = ref(false)
const deleteSessionData = ref<Session | null>(null)
const deleteWorkspaceChecked = ref(false)

// 移动访问：弹窗开关与「有任一入口开启」的小绿点状态
const mobileAccessDialogVisible = ref(false)
const mobileAccessActive = ref(false)

async function refreshMobileAccessActive() {
  if (!isElectron) return
  try {
    const status = await apiService.getMobileAccessStatus()
    mobileAccessActive.value = status.lan.enabled || status.public.enabled
  } catch {
    // 后端未就绪：保持原状态
  }
}

// 弹窗关闭后刷新小绿点（用户可能在弹窗里停止/开启了访问）
watch(mobileAccessDialogVisible, (open) => {
  if (!open) void refreshMobileAccessActive()
})

// 移动会话到分组弹窗状态
const moveGroupDialogVisible = ref(false)
const moveGroupOptions = ref<{ label: string; value: string; icon: string | null }[]>([])
const moveSelectedGroupId = ref('')
const moveTargetSession = ref<Session | null>(null)

// 是否正在初始化加载
const isInitializing = ref(false)
/** 是否正在进行侧栏对账（与初始化/加载更多互斥） */
const isReconciling = ref(false)
/** 本窗口发起的会话级侧栏写操作代际（分组写操作由 sessionGroupStore.mutationEpoch 记录） */
const localSidebarMutationEpoch = ref(0)
const bumpLocalSidebarMutation = (): void => {
  localSidebarMutationEpoch.value += 1
}
const currentSidebarMutationEpoch = (): number =>
  sessionGroupStore.mutationEpoch + localSidebarMutationEpoch.value

/**
 * 上次已知的侧栏可见分组数（落 localStorage）。
 * 冷启动时分组清单还没回来，先用它估算首屏条数，避免「先按 10 条拉一波、快照到达后再收紧」
 * 造成的可见跳动；快照到达后由 loadSessions 校正。
 */
const lastKnownGroupCount = useStorage(SIDEBAR_GROUP_COUNT_STORAGE_KEY, 0)

/**
 * 首屏每组加载条数（按可见分组数自适应当前档位）。
 * 既是首屏请求的 limit，也是「加载更多」步长与折叠时的回收目标，三处必须同源。
 */
const initialPageSize = ref(resolveSidebarPageSize(lastKnownGroupCount.value))

/** 档位收紧/放宽触发的补拉是否在途（防重入，避免两条路径互相触发） */
const isTierReloading = ref(false)

/** 分组折叠代数：用于丢弃请求期间被折叠的「加载更多」结果 */
const groupCollapseEpoch = new Map<string, number>()

/** 分组是否有分组级操作（置顶 / 未分组 / 虚拟「通用」桶没有） */
const hasGroupActions = (group: SidebarGroupItem): boolean =>
  group.id !== PINNED_GROUP_ID &&
  group.id !== UNGROUPED_ID &&
  group.kind !== 'general'

/** 分组省略号菜单（手工分组：重命名/删除；目录分组：编辑/归档/删除） */
const handleGroupMenuSelect = (command: string, group: SidebarGroupItem): void => {
  if (sessionGroupStore.groupingMode === 'workspace') {
    if (command === 'edit-project') void handleEditProjectGroup(group)
    else if (command === 'archive-project') void handleArchiveProjectGroup(group)
    else if (command === 'delete-project') void handleDeleteProjectGroup(group)
    return
  }
  if (command === 'edit-group') void handleEditManualGroup(group)
  else if (command === 'archive-group') void handleArchiveGroup(group)
  else if (command === 'delete') void handleDeleteGroup(group)
}

// 打开新建会话面板，指定分组
//
// 入口意图（工作目录 / 分组）走 store，不塞进 URL：相同 URL 的 router.replace 是 no-op，
// 停在新会话页时再点同一分组的「+」不会触发任何导航钩子。store 每次赋新值 → 新建页
// watch 到变化后重新套用（详见 CreateSessionChatPanel 的 lastChoice / lastGroupChoice watch）。
const openNewSession = async (group: SidebarGroupItem) => {
  emit('navigate')
  if (sessionGroupStore.groupingMode === 'workspace') {
    // 「通用」桶没有自身路径：先取公共目录（baseDir 未就绪时先拉一次）
    if (group.kind === 'general') await workspaceStore.ensureBaseDir()
    const workspacePath = resolveGroupWorkspacePath(group, workspaceStore.getPublicPath())
    if (workspacePath) {
      // 目录分组 → 该目录；「通用」桶 → 公共目录。两者都记住，之后顶部「新建任务」/Ctrl+N 沿用
      workspaceStore.applyChoice(workspacePath)
    }
  } else {
    // 手工分组：UNGROUPED_ID（任务列表）显式清空分组，其余记住该分组
    sessionGroupStore.setLastGroupChoice(group.id === UNGROUPED_ID ? null : group.id)
  }
  router.replace({ name: 'Chat', params: { sessionId: NEW_SESSION_ID } })
}

// 当前激活的 tab（根据路由）
const currentActiveTab = computed(() => {
  const routeName = route.name as string
  if (routeName === 'Chat') {
    // 仅在新建会话时高亮"新建任务"，查看已有会话时不高亮
    const sessionId = route.params.sessionId
    const sessionIdStr = Array.isArray(sessionId) ? sessionId[0] : sessionId
    if (sessionIdStr === ASSISTANT_SESSION_ID) return 'assistant'
    return sessionIdStr === NEW_SESSION_ID ? 'chat' : ''
  }
  if (routeName === 'Assistant') return 'assistant'
  if (routeName === 'Agents') return 'agents'
  if (routeName === 'Bots') return 'bots'
  if (routeName === 'SystemSettings') return 'setting'
  if (routeName === 'KnowledgeBase') return 'knowledge-base'
  if (routeName === 'Plugins') return 'plugins'
  if (routeName === 'Scheduler') return 'scheduler'
  if (routeName === 'PluginPage') {
    const pluginId = route.params.pluginId
    const slotKey = route.params.slotKey
    return `plugin:${Array.isArray(pluginId) ? pluginId[0] : pluginId}:${Array.isArray(slotKey) ? slotKey[0] : (slotKey || '')}`
  }
  return ''
})

// 可自定义导航：固定「新建任务」+ 按偏好拆分出直接显示 / 「更多」入口
const resolvedSidebarNav = computed(() =>
  resolveSidebarNav(customizableItems.value, sidebarNavStore.prefs),
)
const displayedNavItems = computed(() => [fixedItem.value, ...resolvedSidebarNav.value.visible])
const moreNavItems = computed(() => resolvedSidebarNav.value.more)
const moreBadge = computed(() => {
  const total = moreNavItems.value.reduce((sum, item) => sum + (item.badge || 0), 0)
  return total > 0 ? total : undefined
})
const isMoreActive = computed(() =>
  moreNavItems.value.some((item) => item.key === currentActiveTab.value),
)

// 「更多」弹层：more = 快捷入口列表；customize = 勾选/拖拽草稿
const navMenuRef = ref<HTMLElement | null>(null)
const moreButtonRef = ref<HTMLElement | null>(null)
const morePanelVisible = ref(false)
const morePanelMode = ref<'more' | 'customize'>('more')
/** 通过右键菜单打开自定义面板时直接指定坐标（此时「更多」可能已隐藏） */
const morePanelPosition = ref<{ left: number; top: number } | null>(null)
/** 记录本次是 hover 打开的，避免随后点击「更多」把刚展开的菜单又关掉 */
let moreOpenedByHover = false
let moreHoverOpenTimer: number | null = null
let moreHoverCloseTimer: number | null = null

// 导航区右键菜单：全部入口直接显示时「更多」已隐藏，仍可从这里进入自定义
const navContextMenu = ref({ visible: false, x: 0, y: 0 })
// 弹层挂在 body 下，不能靠侧栏 DOM 的 :hover 判断用户是否还在操作。
const dropdownVisible = ref(false)
const previewHeld = computed(() => dropdownVisible.value || morePanelVisible.value
  || navContextMenu.value.visible || dragSourceGroupId.value !== null)
defineExpose({ previewHeld })

const closeNavContextMenu = () => {
  navContextMenu.value = { ...navContextMenu.value, visible: false }
}

const openSidebarCustomizeFromContextMenu = () => {
  if (morePanelVisible.value && morePanelMode.value === 'customize') return
  const top = navContextMenu.value.y
  const navRect = navMenuRef.value?.getBoundingClientRect()
  closeMorePanel()
  morePanelPosition.value = {
    left: (navRect?.right ?? 285) + 8,
    top,
  }
  morePanelMode.value = 'customize'
  morePanelVisible.value = true
}

const navContextMenuItems = computed<ContextMenuItem[]>(() => [
  {
    label: t('ui.sidebar.customizeSidebar'),
    icon: SettingsIcon,
    onClick: openSidebarCustomizeFromContextMenu,
  },
])

const handleNavContextMenu = (event: MouseEvent) => {
  event.preventDefault()
  // 自定义面板打开时不打断当前草稿
  if (morePanelVisible.value && morePanelMode.value === 'customize') return
  closeMorePanel()
  navContextMenu.value = { visible: true, x: event.clientX, y: event.clientY }
}

const cancelMoreHoverOpen = () => {
  if (moreHoverOpenTimer === null) return
  window.clearTimeout(moreHoverOpenTimer)
  moreHoverOpenTimer = null
}

const cancelMoreHoverClose = () => {
  if (moreHoverCloseTimer === null) return
  window.clearTimeout(moreHoverCloseTimer)
  moreHoverCloseTimer = null
}

const cancelMoreHoverTimers = () => {
  cancelMoreHoverOpen()
  cancelMoreHoverClose()
}

const scheduleMoreHoverClose = () => {
  if (!morePanelVisible.value || morePanelMode.value === 'customize') return
  cancelMoreHoverClose()
  moreHoverCloseTimer = window.setTimeout(() => {
    moreHoverCloseTimer = null
    if (morePanelMode.value === 'customize') return
    morePanelVisible.value = false
  }, 180)
}

const handleMoreMouseEnter = () => {
  cancelMoreHoverClose()
  if (morePanelVisible.value || moreHoverOpenTimer !== null) return
  // 略作延迟，避免鼠标划过侧栏时闪出弹层；进入弹层会取消关闭计时
  moreHoverOpenTimer = window.setTimeout(() => {
    moreHoverOpenTimer = null
    if (morePanelVisible.value) return
    morePanelPosition.value = null
    morePanelMode.value = 'more'
    morePanelVisible.value = true
    moreOpenedByHover = true
  }, 120)
}

const handleMoreMouseLeave = () => {
  cancelMoreHoverOpen()
  scheduleMoreHoverClose()
}

const closeMorePanel = () => {
  cancelMoreHoverTimers()
  moreOpenedByHover = false
  morePanelVisible.value = false
  morePanelPosition.value = null
  morePanelMode.value = 'more'
}

const toggleMorePanel = () => {
  cancelMoreHoverTimers()
  if (morePanelVisible.value) {
    // 自定义模式不能从「更多」按钮直接关闭，避免丢掉尚未点「完成」的草稿
    if (morePanelMode.value === 'customize') return
    // hover 展开后点击按钮保持展开，关闭交给移出/点外部
    if (moreOpenedByHover) return
    morePanelVisible.value = false
    return
  }
  moreOpenedByHover = false
  morePanelPosition.value = null
  morePanelMode.value = 'more'
  morePanelVisible.value = true
}

watch(morePanelVisible, (visible) => {
  if (!visible) {
    cancelMoreHoverTimers()
    moreOpenedByHover = false
    morePanelPosition.value = null
  }
})

onBeforeUnmount(cancelMoreHoverTimers)

watch(() => props.previewing, (previewing) => {
  // 鼠标刚经过「更多」就按 Esc：不能让延时菜单在侧栏收回后才弹出。
  if (!previewing && !layoutStore.sidebarEffectiveVisible) {
    closeMorePanel()
    closeNavContextMenu()
  }
})

watch(() => route.fullPath, () => {
  closeMorePanel()
  if (props.previewing) emit('navigate')
})

// 当前会话 ID
const currentSessionId = computed(() => {
  const sessionId = route.params.sessionId
  return Array.isArray(sessionId) ? sessionId[0] : sessionId
})

// 窗口可见/聚焦状态（用于侧边栏未读徽标与待答胶囊显示；SSE 事件由 useSessionEvents 统一管理）
const windowHidden = ref(false)
const windowFocused = ref(true)
const windowInactive = computed(() => windowHidden.value || !windowFocused.value)

const handleWindowVisibility = () => {
  windowHidden.value = document.hidden
}
const handleWindowFocus = () => {
  windowFocused.value = true
}
const handleWindowBlur = () => {
  windowFocused.value = false
}

onMounted(() => {
  windowFocused.value =
    typeof document.hasFocus === 'function' ? document.hasFocus() : true
  document.addEventListener('visibilitychange', handleWindowVisibility)
  window.addEventListener('focus', handleWindowFocus)
  window.addEventListener('blur', handleWindowBlur)
  void refreshMobileAccessActive()
})

onBeforeUnmount(() => {
  document.removeEventListener('visibilitychange', handleWindowVisibility)
  window.removeEventListener('focus', handleWindowFocus)
  window.removeEventListener('blur', handleWindowBlur)
})

/**
 * 判断指定分组是否正在加载
 */
const isLoadingGroup = (groupId: string) => {
  return sessionGroupStore.loadingMoreGroupId === groupId || isInitializing.value
}

/** 分组显示名：虚拟「通用」桶走 i18n，其余用实体名 */
const getGroupDisplayName = (group: SidebarGroupItem): string => {
  if (group.kind === 'general') return t('ui.sidebar.projectGeneral')
  return group.name
}

// 展示的分组列表（手工分组 / 目录分组 + 虚拟置顶与通用桶）
const displayGroups = computed((): SidebarGroupItem[] => {
  const workspaceMode = sessionGroupStore.groupingMode === 'workspace'
  const groups: SidebarGroupItem[] = workspaceMode
    ? [...sessionGroupStore.sortedProjectGroups]
    : [...sessionGroupStore.sortedGroups]

  // 置顶分区：跨分组聚合，固定在最顶部；无置顶会话时整段不渲染
  if (sessionStore.getPinnedSessions().length > 0) {
    groups.unshift({
      id: PINNED_GROUP_ID,
      name: t('ui.sidebar.pinnedSection'),
      sortOrder: -1
    })
  }

  if (workspaceMode) {
    // 「通用」桶已由 store 追加在末尾（sortOrder 为最大值）
    return groups
  }

  // 手工分组模式：始终在最后添加未分组
  groups.push({
    id: UNGROUPED_ID,
    name: t('ui.sidebar.taskList'),
    sortOrder: groups.length
  })
  return groups
})

// 获取分组内的会话（从 sessionStore 统一数据源获取，受分页可见窗口截断）
const getGroupSessions = (groupId: string): Session[] => {
  if (groupId === PINNED_GROUP_ID) {
    // 置顶区不占分组分页配额，但全量渲染会把项目区挤出视口：超过上限先只渲染前 N 条
    const pinned = sessionStore.getPinnedSessions()
    return pinnedShowAll.value ? pinned : pinned.slice(0, SIDEBAR_PINNED_SECTION_LIMIT)
  }
  if (sessionGroupStore.groupingMode === 'workspace') {
    return sessionStore.getVisibleSessionsByProjectGroup(
      groupId,
      sessionGroupStore.projectGroups,
    )
  }
  const groupIdParam = groupId === UNGROUPED_ID ? null : groupId
  return sessionStore.getVisibleSessionsByGroup(groupIdParam)
}

/** 参与首屏档位计算的分组数（排除「已置顶」虚拟分区：它不占分组配额） */
const sidebarGroupCount = (): number =>
  displayGroups.value.filter((group) => group.id !== PINNED_GROUP_ID).length

/**
 * 计算首屏档位用的分组数。
 *
 * 分组清单尚未加载时（冷启动首帧）live 计数只剩「任务列表」一项，会把档位误判成最宽松档，
 * 因此此时退回 localStorage 里上次已知的分组数；清单到位后一律以 live 为准。
 */
const effectiveGroupCount = (): number => {
  const live = sidebarGroupCount()
  const groupsLoaded =
    sessionGroupStore.groupingMode === 'workspace'
      ? sessionGroupStore.projectGroupsLoaded
      : sessionGroupStore.hasLoaded
  return groupsLoaded ? live : lastKnownGroupCount.value
}

// 置顶数回落到上限内时复位「显示更多」，避免取消置顶后曾残留的展开态把按钮判据弄反
watch(
  () => sessionStore.getPinnedSessions().length,
  (count) => {
    if (count <= SIDEBAR_PINNED_SECTION_LIMIT) pinnedShowAll.value = false
  },
)

/**
 * 本地该桶是否仍有被分页窗口截断的会话。
 *
 * 目录模式下桶 id 不是 session.groupId，store 无法自行判断，必须由这里按桶口径算好再传入
 * resetGroupPagination，否则折叠后 hasMore 不会复位、「加载更多」入口会消失。
 */
const hasLocalSessionsBeyond = (groupId: string, count: number): boolean => {
  if (sessionGroupStore.groupingMode === 'workspace') {
    return sessionStore.getSessionsByProjectGroup(
      groupId,
      sessionGroupStore.projectGroups,
    ).length > count
  }
  return sessionStore.getSessionsByGroup(
    groupId === UNGROUPED_ID ? null : groupId,
  ).length > count
}

/** 把某个分组的可见窗口回收到首屏数量（折叠分组时调用） */
const collapseGroupPagination = (groupId: string): void => {
  if (groupId === PINNED_GROUP_ID) return
  sessionStore.resetGroupPagination(
    groupId,
    initialPageSize.value,
    hasLocalSessionsBeyond(groupId, initialPageSize.value),
  )
}

// ===== 分组拖拽排序（原生 HTML5 DnD）=====
// 目录模式：只有真实目录分组可拖（虚拟「通用」桶固定末尾）；
// 手工分组模式：真实分组可拖，「已置顶」「任务列表」是虚拟分区。
const isGroupDraggable = (group: SidebarGroupItem): boolean => {
  if (sessionGroupStore.groupingMode === 'workspace') {
    return group.kind === 'workspace'
  }
  return group.id !== PINNED_GROUP_ID && group.id !== UNGROUPED_ID
}

const onGroupDragStart = (event: DragEvent, group: SidebarGroupItem): void => {
  if (!isGroupDraggable(group)) return
  dragSourceGroupId.value = group.id
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData('text/plain', group.id)
  }
}

const onGroupDragOver = (event: DragEvent, group: SidebarGroupItem): void => {
  if (!dragSourceGroupId.value || !isGroupDraggable(group) || group.id === dragSourceGroupId.value) return
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
  dragOverGroupId.value = group.id
}

const onGroupDrop = async (event: DragEvent, target: SidebarGroupItem): Promise<void> => {
  const sourceId = dragSourceGroupId.value
  dragSourceGroupId.value = null
  dragOverGroupId.value = null
  if (!sourceId || !isGroupDraggable(target) || sourceId === target.id) return
  event.preventDefault()

  const workspaceMode = sessionGroupStore.groupingMode === 'workspace'
  const orderedIds = workspaceMode
    ? sessionGroupStore.sortedProjectGroups
        .filter((g) => g.kind === 'workspace')
        .map((g) => g.id)
    : sessionGroupStore.sortedGroups.map((g) => g.id)
  const from = orderedIds.indexOf(sourceId)
  const to = orderedIds.indexOf(target.id)
  if (from === -1 || to === -1) return
  orderedIds.splice(to, 0, orderedIds.splice(from, 1)[0])

  const success = workspaceMode
    ? await sessionGroupStore.reorderProjectGroups(orderedIds)
    : await sessionGroupStore.reorderGroups(orderedIds)
  if (!success) toast.error(t('session.group.reorderFailed'))
}

const onGroupDragEnd = (): void => {
  dragSourceGroupId.value = null
  dragOverGroupId.value = null
}

// 分组是否展开（置顶分区用独立本地折叠态，不落分组 store）
const isGroupExpanded = (groupId: string): boolean => {
  if (groupId === PINNED_GROUP_ID) return pinnedExpanded.value
  if (groupId === UNGROUPED_ID) {
    return sessionGroupStore.isExpanded(UNGROUPED_ID)
  }
  return sessionGroupStore.isExpanded(groupId)
}

// 切换分组展开/折叠
const toggleGroupExpand = (groupId: string): void => {
  if (groupId === PINNED_GROUP_ID) {
    pinnedExpanded.value = !pinnedExpanded.value
    // 收起置顶区同时丢弃「显示更多」，再展开时回到上限内的收敛状态
    if (!pinnedExpanded.value) pinnedShowAll.value = false
    return
  }
  const wasExpanded = isGroupExpanded(groupId)
  sessionGroupStore.toggleExpand(groupId)
  if (wasExpanded) {
    // 折叠即丢弃「加载更多」出来的会话：可见数量缩回首屏数量
    groupCollapseEpoch.set(groupId, (groupCollapseEpoch.get(groupId) ?? 0) + 1)
    collapseGroupPagination(groupId)
  }
}

/**
 * 分组底部入口是否显示。
 *
 * - 置顶分区：只在超过上限时显示「显示更多 / 显示更少」切换（不接分页接口）
 * - 其它分组：只在服务端仍报告 hasMore 时显示「点击加载更多」
 */
const groupHasMoreSessions = (groupId: string): boolean => {
  if (groupId === PINNED_GROUP_ID) {
    return sessionStore.getPinnedSessions().length > SIDEBAR_PINNED_SECTION_LIMIT
  }
  return sessionStore.groupHasMore(groupId)
}

/** 置顶分区的底部按钮文案（未超上限时不会渲染） */
const pinnedToggleLabel = computed(() =>
  pinnedShowAll.value
    ? t('ui.sidebar.showLess')
    : t('ui.sidebar.showMore'),
)

/** 置顶分区底部按钮：在「上限内」与「全部」之间切换（纯本地，无请求） */
const togglePinnedShowAll = (): void => {
  pinnedShowAll.value = !pinnedShowAll.value
}

type SidebarLoadMode = 'initial' | 'reconcile'

/**
 * 加载/对账侧栏。
 *
 * - initial：首屏/切换分组模式。每组拉首屏条数，置顶失败可忽略。
 * - reconcile：修订号变化/重连后的对账。基础请求仍用首屏条数，但对已经
 *   加载更多的桶再拉一次完整可见窗口，避免把某个桶的深度放大到所有分组；
 *   置顶或扩展窗口任一失败即整次放弃，交给同步器退避重试。
 *
 * 返回值：true = 已应用；false = 因忙/代际冲突跳过（同步器会稍后重试）。
 */
const loadSessions = async (
  options: { mode?: SidebarLoadMode; reason?: string } = {},
): Promise<boolean> => {
  const mode = options.mode ?? 'initial'
  if (mode === 'initial') {
    if (isInitializing.value || isReconciling.value) return false
    isInitializing.value = true
  } else {
    if (
      isInitializing.value ||
      isReconciling.value ||
      sessionGroupStore.loadingMoreGroupId
    ) {
      return false
    }
    isReconciling.value = true
  }

  const startKey = apiService.getSidebarStateKey()
  // 对账时把远端会话事件也计入代际：事件比在途快照新时丢弃重拉
  const epochOf = (): number =>
    currentSidebarMutationEpoch() +
    (mode === 'reconcile' ? sessionStore.sidebarEventEpoch : 0)
  const startEpoch = epochOf()
  try {
    // 首屏条数由可见分组数决定（见 resolveSidebarPageSize）。分组清单未就绪时用上次已知值，
    // 避免冷启动先按最宽松档拉一波、快照到达后再收紧造成可见跳动。
    const pageSize = resolveSidebarPageSize(effectiveGroupCount())
    initialPageSize.value = pageSize

    const workspaceMode = sessionGroupStore.groupingMode === 'workspace'
    // 分组区与置顶区并行拉取：initial 时置顶失败不拖垮主列表；
    // reconcile 时置顶失败必须整体放弃（否则会把本地置顶状态误清空）。
    const [sidebarResult, pinnedResult] = await Promise.allSettled([
      workspaceMode
        ? apiService.fetchSidebarSessions(pageSize, 'workspace')
        : apiService.fetchSidebarSessions(pageSize),
      apiService.fetchPinnedSessions(),
    ])
    if (sidebarResult.status === 'rejected') throw sidebarResult.reason
    const data = sidebarResult.value as
      | SidebarSessionsResponse
      | SidebarProjectSessionsResponse
    const pinned =
      pinnedResult.status === 'fulfilled'
        ? pinnedResult.value?.items || []
        : null
    if (mode === 'reconcile' && pinned === null) {
      throw new Error('侧栏置顶清单拉取失败')
    }

    let buckets: SidebarBucketSnapshot[] = (data.groupSessions || []).map(
      (gs) => ({
        bucketId: workspaceMode
          ? (gs.groupId ?? GENERAL_PROJECT_GROUP_ID)
          : gs.groupId === null
            ? UNGROUPED_ID
            : gs.groupId,
        items: gs.items || [],
        hasMore: gs.hasMore,
      }),
    )

    // 对账：已加载更多的桶补拉完整可见窗口（只对这类桶发请求，避免全局放大）
    if (mode === 'reconcile') {
      const expanded = buckets.filter(
        (bucket) => sessionStore.getLoadedCount(bucket.bucketId) > pageSize,
      )
      const refreshed = await Promise.all(
        expanded.map(async (bucket) => {
          const count = sessionStore.getLoadedCount(bucket.bucketId)
          const page = workspaceMode
            ? await apiService.fetchSessions(
                0,
                count,
                undefined,
                undefined,
                false,
                bucket.bucketId,
              )
            : await apiService.fetchSessions(
                0,
                count,
                bucket.bucketId === UNGROUPED_ID ? null : bucket.bucketId,
              )
          const items = page.items || []
          return {
            bucketId: bucket.bucketId,
            items,
            hasMore: page.hasMore ?? items.length < (page.total || 0),
          } satisfies SidebarBucketSnapshot
        }),
      )
      const byId = new Map(refreshed.map((bucket) => [bucket.bucketId, bucket]))
      buckets = buckets.map((bucket) => byId.get(bucket.bucketId) ?? bucket)
    }

    // 请求期间发生了本地写/远端事件：丢弃这次旧快照，交给同步器重跑
    if (epochOf() !== startEpoch) {
      if (mode === 'initial') {
        // 首屏没有同步器兜底：稍后按最新状态重拉一次
        setTimeout(() => {
          void loadSessions({ mode: 'initial', reason: 'epoch-retry' })
        }, 200)
      }
      return false
    }

    applySidebarSnapshot(
      { sessionStore, sessionGroupStore },
      {
        mode: workspaceMode ? 'workspace' : 'group',
        groups: workspaceMode
          ? (data as SidebarProjectSessionsResponse).groups || []
          : (data as SidebarSessionsResponse).groups || [],
        buckets,
        pinned,
        activeSessionId: currentSessionId.value || sessionStore.activeSessionId,
      },
    )
    stateSync.markApplied(startKey)

    // 记住权威分组数：下次冷启动在分组清单到达前就能用正确档位发首个请求。
    // 档位本身的切换由下方 watch 负责（分组增删、切换分组模式都经过它），这里不重复处理。
    lastKnownGroupCount.value = sidebarGroupCount()
    return true
  } catch (error) {
    console.error(
      mode === 'reconcile' ? '侧栏对账失败:' : '获取对话列表失败:',
      error,
    )
    if (mode === 'reconcile') throw error
    // 首屏失败后不要让同步器永远处于“未应用”状态：标记一次空基线，
    // 后续修订号推送/可见性恢复可以触发 reconcile 兜底重试。
    stateSync.markApplied(null)
    return false
  } finally {
    if (mode === 'initial') isInitializing.value = false
    else isReconciling.value = false
  }
}

/**
 * 侧栏修订号同步：分组/项目分组/自动标题等没有逐条事件的结构性变更，
 * 由服务端广播修订号，这里重拉快照对账。
 */
const stateSync = new SidebarStateSync({
  getStateKey: () => apiService.getSidebarStateKey(),
  subscribe: (listener) => apiService.onSidebarState(listener),
  ping: () => apiService.requestSidebarStateCheck(),
  refresh: async () => {
    // reconcile 失败时 loadSessions 会 throw，交给同步器退避重试
    return await loadSessions({ mode: 'reconcile', reason: 'state-sync' })
  },
  isVisible: () =>
    typeof document === 'undefined' || document.visibilityState !== 'hidden',
  onError: (error) => {
    console.warn('[sidebar] 对账失败，稍后重试:', error)
  },
})

onMounted(() => {
  stateSync.start()
  // 相对时间每 30s 刷新；回前台立即补一次，避免后台 timer 被节流后显示旧值
  nowTickTimer = setInterval(refreshNowTick, 30_000)
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', handleNowVisibility)
  }
})

/**
 * 首屏档位随可见分组数变化（分组/项目增删、切换分组模式都会经过这里）。
 *
 * 只在「跨档」时动作，停留同一档位不做任何事——否则每次对账都会把用户已经
 * 「加载更多」出来的深度抹掉。
 * - 收紧：本地把各组窗口压到新档位（会话数据仍在，随即把 hasMore 置回 true 可再展开）
 * - 放宽：本地现有数据不够填满新档位，补拉一次首屏快照
 *
 * source 用 effectiveGroupCount 而不是 sidebarGroupCount：切换分组模式时目标清单还没加载，
 * live 计数是 0，直接取会把「清单未就绪」误判成「分组变少 → 放宽」并触发无谓补拉。
 */
watch(
  () => effectiveGroupCount(),
  async (count, previous) => {
    if (previous === undefined || count === previous) return
    const desired = resolveSidebarPageSize(count)
    if (desired === initialPageSize.value) return
    const tightened = desired < initialPageSize.value
    initialPageSize.value = desired
    if (tightened) {
      sessionStore.shrinkGroupWindowsTo(desired)
      return
    }
    // 放宽：正在首屏/对账/补拉时不叠加请求，下一次快照会自然带上新档位
    if (isInitializing.value || isReconciling.value || isTierReloading.value) return
    isTierReloading.value = true
    try {
      await loadSessions({ mode: 'initial', reason: 'page-size-tier' })
    } finally {
      isTierReloading.value = false
    }
  },
)

onBeforeUnmount(() => {
  stateSync.stop()
  if (nowTickTimer) {
    clearInterval(nowTickTimer)
    nowTickTimer = null
  }
  if (typeof document !== 'undefined') {
    document.removeEventListener('visibilitychange', handleNowVisibility)
  }
})

// 为指定分组加载更多会话
const loadMoreForGroup = async (groupId: string) => {
  if (
    sessionGroupStore.loadingMoreGroupId ||
    isInitializing.value ||
    isReconciling.value
  ) {
    return
  }

  const workspaceMode = sessionGroupStore.groupingMode === 'workspace'
  const currentSessions = getGroupSessions(groupId)
  const collapseEpoch = groupCollapseEpoch.get(groupId) ?? 0

  sessionGroupStore.setLoadingMore(groupId)
  try {
    // 步长 = 当前档位（与首屏一致）：一次「加载更多」正好多出一个首屏页
    const step = initialPageSize.value
    const data = workspaceMode
      ? await apiService.fetchSessions(
          currentSessions.length,
          step,
          undefined,
          undefined,
          false,
          groupId,
        )
      : await apiService.fetchSessions(
          currentSessions.length,
          step,
          groupId === UNGROUPED_ID ? null : groupId,
        )

    // 请求期间分组被折叠：本页按丢弃处理，展开后仍只保留首屏数量
    if ((groupCollapseEpoch.get(groupId) ?? 0) !== collapseEpoch) {
      sessionStore.setHasMore(groupId, (data.items?.length || 0) > 0)
      return
    }

    if (data.items && data.items.length > 0) {
      // 写入统一数据源
      for (const session of data.items) {
        sessionStore.setSession(session)
      }
      sessionStore.setLoadedCount(groupId, currentSessions.length + data.items.length)
      sessionStore.setHasMore(groupId, data.hasMore ?? (currentSessions.length + data.items.length) < (data.total || 0))

      // 同步流式状态
      for (const session of data.items) {
        if (session.isStreaming) {
          sessionStore.syncStreamingState(session.id, true)
        }
      }
    } else {
      // 空返回：服务端没有更多了。不写这里的话 hasMore 保持 Map 缺省值 true，
      // 「加载更多」入口会永久残留，用户反复点击却什么都拿不到。
      sessionStore.setHasMore(groupId, false)
    }
  } catch (error) {
    console.error(`加载分组 ${groupId} 更多会话失败:`, error)
  } finally {
    sessionGroupStore.setLoadingMore(null)
  }
}

// 侧边栏状态辅助方法
// 当前 hover 的会话 id（驱动标题滚动查看全文；时间/more 显隐由 CSS 处理）
const hoveredSessionId = ref<string | null>(null)

/** 相对时间刷新时钟：30s 一跳，跨分钟/小时后侧栏时间自动更新 */
const nowTick = ref(Date.now())

/** 侧栏最后活跃文案（紧凑单位）；空值返回空字符串，尾部槽位仍保留宽度 */
function formatLastActive(session: Session): string {
  const parts = relativeTimeParts(
    session.lastActiveAt || session.updatedAt,
    nowTick.value,
  )
  if (!parts) return ''
  if (parts.kind === 'justNow') return t('ui.sidebar.lastActive.justNow')
  if (parts.kind === 'date') {
    const sameYear =
      parts.date.getFullYear() === new Date(nowTick.value).getFullYear()
    return sameYear
      ? parts.date.toLocaleDateString(locale.value, {
          month: 'numeric',
          day: 'numeric',
        })
      : parts.date.toLocaleDateString(locale.value, {
          // 跨年用两位年份，避免完整年份把右侧时间拉得过宽
          year: '2-digit',
          month: 'numeric',
          day: 'numeric',
        })
  }
  return t(`ui.sidebar.lastActive.${parts.kind}`, { n: parts.value })
}

/** 时间槽 title：本地化绝对时间，hover 前可看到精确值 */
function formatAbsoluteTime(session: Session): string {
  const value = session.lastActiveAt || session.updatedAt
  if (!value) return ''
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString(locale.value)
}

let nowTickTimer: ReturnType<typeof setInterval> | null = null
const refreshNowTick = (): void => {
  nowTick.value = Date.now()
}
const handleNowVisibility = (): void => {
  if (!document.hidden) refreshNowTick()
}

const getSessionUnread = (sessionId: string): boolean => {
  return sessionStore.getSidebarFlag(sessionId, 'unread')
}

const getSessionWorking = (sessionId: string): boolean => {
  return sessionStore.getSidebarFlag(sessionId, 'working')
}

/** 该会话是否有未应答的交互卡（审批/询问）。渲染路径必须走 peek（不建缓存，见 store 注释） */
const getSessionAwaiting = (sessionId: string): boolean => {
  return sessionStore.peekSessionPendingAskQueue(sessionId).length > 0
}

/** 排队消息数（渲染路径走 peek，不创建缓存） */
const getSessionQueuedCount = (sessionId: string): number => {
  return sessionStore.peekQueueCount(sessionId)
}

/** 待答数量（>1 时胶囊提示还有几个在排队） */
const getSessionAwaitingCount = (sessionId: string): number => {
  return sessionStore.peekSessionPendingAskQueue(sessionId).length
}

/** 胶囊文案：审批 → 待批准；询问 → 待回复 */
const getSessionAwaitingLabel = (sessionId: string): string => {
  return sessionStore.peekSessionPendingAsk(sessionId)?.kind === 'ask'
    ? t('ui.sidebar.awaitingReply')
    : t('ui.sidebar.awaitingApproval')
}

/** 胶囊提示：优先显示卡片标题（「计划审批」「命令需要批准」…）；排队多个时显示数量 */
const getSessionAwaitingTooltip = (sessionId: string): string => {
  const count = getSessionAwaitingCount(sessionId)
  if (count > 1) return t('ui.sidebar.awaitingTooltipCount', { n: count })
  const ask = sessionStore.peekSessionPendingAsk(sessionId)
  return ask?.title
    ? t('ui.sidebar.awaitingTooltipWithTitle', { title: ask.title })
    : t('ui.sidebar.awaitingTooltip')
}

// 选择会话
const selectSession = (session: Session) => {
  // 进入会话时标记为已读
  sessionStore.setSidebarFlag(session.id, 'unread', false)
  router.replace({ name: 'Chat', params: { sessionId: session.id } })
  // 点击当前会话不触发路由变更，也应结束临时展开。
  emit('navigate')
  // 移动端抽屉：选择会话后自动收起侧栏（桌面并排布局不受影响）
  if (isMobileDevice) layoutStore.setSidebarVisible(false)
}

// 处理导航点击
const handleNavClick = (tab: string) => {
  closeMorePanel()
  emit('navigate')
  // 移动端抽屉：导航跳转后自动收起侧栏
  if (isMobileDevice) layoutStore.setSidebarVisible(false)
  if (tab === 'chat') {
    router.replace({ name: 'Chat', params: { sessionId: NEW_SESSION_ID } })
  } else if (tab === 'assistant') {
    sessionStore.setSidebarFlag(ASSISTANT_SESSION_ID, 'unread', false)
    void apiService.markAssistantProactiveRead().catch(() => {})
    router.replace({ name: 'Assistant' })
  } else if (tab === 'agents') {
    router.replace({ name: 'Agents' })
  } else if (tab === 'bots') {
    router.replace({ name: 'Bots' })
  } else if (tab === 'setting') {
    router.replace({ name: 'SystemSettings' })
  } else if (tab === 'knowledge-base') {
    router.replace({ name: 'KnowledgeBase' })
  } else if (tab === 'plugins') {
    router.replace({ name: 'Plugins' })
  } else if (tab === 'scheduler') {
    router.replace({ name: 'Scheduler' })
  } else if (tab.startsWith('plugin:')) {
    // v3：插件全页工作台。key 形如 `plugin:<pluginId>:<slotKey>`
    const [, pluginId, slotKey] = tab.split(':')
    router.replace({ name: 'PluginPage', params: { pluginId, slotKey: slotKey || '' } })
  }
}

// 处理会话下拉菜单选择
const handleDropdownSelect = (command: string, session: Session) => {
  if (command === 'pin') {
    handlePinSession(session)
  } else if (command === 'rename') {
    handleRenameSession(session)
  } else if (command === 'move') {
    handleMoveSession(session)
  } else if (command === 'archive') {
    handleArchiveSession(session)
  } else if (command === 'delete') {
    handleDeleteSession(session)
  }
}

/**
 * 置顶 / 取消置顶会话
 *
 * 乐观更新：先本地改（侧边栏「已置顶」分区立即响应），再落后端；失败回滚 + 报错。
 * 本窗口自己发起的变更不会被自身 SSE 回环覆盖（useSessionEvents 过滤 source===self），
 * 因此本地更新是必需的而非可选优化。
 * 无二次确认（归档才有确认）。
 */
const handlePinSession = async (session: Session) => {
  const next = !session.pinned
  bumpLocalSidebarMutation()
  sessionStore.setSessionPinned(session.id, next)
  try {
    await apiService.updateSession(session.id, { pinned: next })
    bumpLocalSidebarMutation()
    toast.success(next ? t('ui.sidebar.pinned') : t('ui.sidebar.unpinned'))
  } catch (error) {
    // 回滚到原状态
    sessionStore.setSessionPinned(session.id, !next)
    bumpLocalSidebarMutation()
    console.error('置顶会话失败:', error)
    toast.error(t('ui.sidebar.pinFailed'))
  }
}

/**
 * 归档会话
 */
const handleArchiveSession = async (session: Session) => {
  const confirmed = await confirm(t('ui.sidebar.archiveTitle'), t('ui.sidebar.archiveConfirm', { title: session.title }), {
    type: 'info',
    confirmText: t('ui.sidebar.archive'),
    cancelText: t('common.cancel')
  })
  if (!confirmed) return

  try {
    const result = await apiService.archiveSession(session.id, true)
    if (result.success) {
      bumpLocalSidebarMutation()
      // 从 sessionStore 中删除（不再展示在侧边栏）
      sessionStore.removeSession(session.id)
      sessionStore.clearSidebarState(session.id)
      // 如果归档的是当前会话，跳转到新建会话页面
      if (currentSessionId.value === session.id) {
        router.replace({ name: 'Chat', params: { sessionId: NEW_SESSION_ID } })
      }
      toast.success(t('ui.sidebar.archived'))
    }
  } catch (error) {
    console.error('归档失败:', error)
    toast.error(getErrorMessage(error) || t('ui.sidebar.archiveFailed'))
  }
}

/**
 * 移动会话到分组
 */
const handleMoveSession = (session: Session) => {
  // 构建分组选项，顺序与侧边栏一致
  const groupOptions = sessionGroupStore.groups.map(g => ({
    label: g.name,
    value: g.id,
    icon: g.icon ?? null,
  }))
  groupOptions.push({ label: t('ui.sidebar.ungrouped'), value: UNGROUPED_ID, icon: null })

  moveGroupOptions.value = groupOptions
  moveTargetSession.value = session
  moveSelectedGroupId.value = session.groupId || UNGROUPED_ID
  moveGroupDialogVisible.value = true
}

/**
 * 确认移动会话到分组
 */
const confirmMoveSession = async () => {
  try {
    const session = moveTargetSession.value
    if (!session) return

    const targetGroupId = moveSelectedGroupId.value
    const groupIdToSet = targetGroupId === UNGROUPED_ID ? null : targetGroupId

    // 调用API更新
    await apiService.updateSession(session.id, { groupId: groupIdToSet })
    bumpLocalSidebarMutation()

    // 更新统一数据源中的分组ID
    sessionStore.moveSession(session.id, groupIdToSet)

    toast.success(t('ui.sidebar.moved'))
    moveGroupDialogVisible.value = false
    moveTargetSession.value = null
  } catch (error) {
    console.error('移动会话失败:', error)
    toast.error(t('ui.sidebar.moveFailed'))
  }
}

/**
 * 编辑手工分组：打开弹窗（名称 + 图标）
 */
const handleEditManualGroup = (group: SidebarGroupItem) => {
  const target = sessionGroupStore.groups.find((g) => g.id === group.id)
  if (!target) return
  openGroupEditDialog('group', target)
}

/**
 * 删除分组
 */
const handleDeleteGroup = async (group: SidebarGroupItem) => {
  try {
    const confirmed = await confirm(t('ui.sidebar.deleteGroupTitle'), t('ui.sidebar.deleteGroupConfirm', { name: group.name }), {
      type: 'warning',
      confirmText: t('common.delete'),
      cancelText: t('common.cancel')
    })

    if (confirmed) {
      bumpLocalSidebarMutation()
      // 将该分组下的所有会话移到未分组（统一数据源中批量更新）。
      // 注意：不能只遍历 getSessionsByGroup（它排除了置顶项）——置顶会话同样属于该分组，
      // 后端 deleteGroup 会一并解绑，本地必须同步，否则取消置顶后会"消失"。
      for (const s of sessionStore.sessionsMap.values()) {
        if (s.groupId === group.id) s.groupId = null
      }

      // 删除分组
      const success = await sessionGroupStore.deleteGroup(group.id)
      if (success) {
        toast.success(t('ui.sidebar.groupDeleted'))
      }
    }
  } catch (error) {
    console.error('删除分组失败:', error)
    toast.error(t('ui.sidebar.deleteGroupFailed'))
  }
}

/**
 * 归档本分组：归档组内全部对话（流式输出中的跳过），分组行保留。
 * 归档后分组仍显示在侧栏（暂无任务），与目录分组的「归档项目」不同。
 */
const handleArchiveGroup = async (group: SidebarGroupItem) => {
  let total = 0
  try {
    total = (await apiService.fetchSessionGroupStats(group.id)).total
  } catch (error) {
    console.warn('获取分组统计失败:', error)
  }

  const confirmed = await confirm(
    t('ui.sidebar.archiveGroupTitle'),
    t('ui.sidebar.archiveGroupConfirm', { name: group.name, count: total }),
    {
      type: 'warning',
      confirmText: t('ui.sidebar.archiveGroup'),
      cancelText: t('common.cancel')
    }
  )
  if (!confirmed) return

  const result = await sessionGroupStore.archiveGroup(group.id)
  if (!result.success) {
    toast.error(t('ui.sidebar.archiveGroupFailed'))
    return
  }

  // 归档是服务端状态变更：按返回的 id 清理本地缓存，避免它们继续以活跃态展示
  const archivedIds = new Set(result.sessionIds)
  for (const id of archivedIds) {
    sessionStore.removeSession(id)
    sessionStore.clearSidebarState(id)
  }
  if (currentSessionId.value && archivedIds.has(currentSessionId.value)) {
    router.replace({ name: 'Chat', params: { sessionId: NEW_SESSION_ID } })
  }

  await loadSessions({ mode: 'reconcile', reason: 'group-archived' })
  toast.success(t('ui.sidebar.groupArchived', { count: result.archived }))
  if (result.skipped > 0) {
    toast.warning(t('ui.sidebar.groupArchiveSkipped', { count: result.skipped }))
  }
}

/** 分组 / 项目编辑弹窗状态（group = null 表示新建手工分组） */
const groupEditDialogVisible = ref(false)
const groupEditKind = ref<'group' | 'project'>('group')
const groupEditGroup = ref<SessionGroup | ProjectGroup | null>(null)

const openGroupEditDialog = (
  kind: 'group' | 'project',
  group: SessionGroup | ProjectGroup | null,
) => {
  groupEditKind.value = kind
  groupEditGroup.value = group
  groupEditDialogVisible.value = true
}

/**
 * 编辑项目：打开弹窗（名称 + 图标，工作目录只读展示）
 */
const handleEditProjectGroup = (group: SidebarGroupItem) => {
  const target = sessionGroupStore.projectGroups.find((g) => g.id === group.id)
  if (!target) return
  openGroupEditDialog('project', target)
}

const handleGroupSaved = async () => {
  await loadSessions({ mode: 'reconcile', reason: 'group-saved' })
}

/**
 * 归档项目：确认后归档其下全部对话（流式输出中的跳过，分组随后从侧栏消失）
 */
const handleArchiveProjectGroup = async (group: SidebarGroupItem) => {
  let total = 0
  try {
    total = (await apiService.fetchProjectGroupStats(group.id)).total
  } catch (error) {
    // 统计失败不阻断操作，确认文案退化为「其下全部对话」
    console.warn('获取项目统计失败:', error)
  }

  const confirmed = await confirm(
    t('ui.sidebar.archiveProjectTitle'),
    t('ui.sidebar.archiveProjectConfirm', { name: getGroupDisplayName(group), count: total }),
    {
      type: 'warning',
      confirmText: t('ui.sidebar.archiveProject'),
      cancelText: t('common.cancel')
    }
  )
  if (!confirmed) return

  const result = await sessionGroupStore.archiveProjectGroup(group.id)
  if (!result.success) {
    toast.error(t('ui.sidebar.archiveProjectFailed'))
    return
  }

  // 归档是服务端状态变更：本地缓存不会自动变成 archived，必须按返回的 id
  // 移除，否则在取消归档前它们仍会以「活跃」状态留在分组里。
  const archivedIds = new Set(result.sessionIds)
  for (const id of archivedIds) {
    sessionStore.removeSession(id)
    sessionStore.clearSidebarState(id)
  }
  if (currentSessionId.value && archivedIds.has(currentSessionId.value)) {
    router.replace({ name: 'Chat', params: { sessionId: NEW_SESSION_ID } })
  }

  sessionStore.resetGroupPagination(
    group.id,
    initialPageSize.value,
    hasLocalSessionsBeyond(group.id, initialPageSize.value),
  )
  await loadSessions({ mode: 'reconcile', reason: 'project-archived' })
  toast.success(t('ui.sidebar.projectArchived', { count: result.archived }))
  if (result.skipped > 0) {
    toast.warning(t('ui.sidebar.projectArchiveSkipped', { count: result.skipped }))
  }
}

/**
 * 删除项目：永久删除其下全部对话，再移除分组行。
 * 工作目录与文件保留；任一会话流式输出时整体拒绝（409），不做部分删除。
 */
const handleDeleteProjectGroup = async (group: SidebarGroupItem) => {
  let total = 0
  try {
    total = (await apiService.fetchProjectGroupStats(group.id)).total
  } catch (error) {
    console.warn('获取项目统计失败:', error)
  }

  const confirmed = await confirm(
    t('ui.sidebar.deleteProjectTitle'),
    t('ui.sidebar.deleteProjectConfirm', { name: getGroupDisplayName(group), count: total }),
    {
      type: 'error',
      danger: true,
      confirmText: t('ui.sidebar.deleteProject'),
      cancelText: t('common.cancel')
    }
  )
  if (!confirmed) return

  const result = await sessionGroupStore.deleteProjectGroup(group.id)
  if (!result.success) {
    toast.error(
      getApiErrorStatus(result.error) === 409
        ? t('ui.sidebar.projectDeleteStreaming')
        : t('ui.sidebar.deleteProjectFailed')
    )
    return
  }

  // 精确清理本地缓存：后端返回的顶层会话 + 同目录下的其它已加载会话（置顶/子会话）
  const affectedIds = new Set(result.sessionIds)
  if (group.pathKey) {
    for (const [id, session] of sessionStore.sessionsMap) {
      if (session.workspaceKey === group.pathKey) affectedIds.add(id)
    }
  }
  for (const id of affectedIds) {
    sessionStore.removeSession(id)
    sessionStore.clearSidebarState(id)
    workflowRunsStore.clearSession(id)
  }
  if (currentSessionId.value && affectedIds.has(currentSessionId.value)) {
    router.replace({ name: 'Chat', params: { sessionId: NEW_SESSION_ID } })
  }

  sessionStore.resetGroupPagination(
    group.id,
    initialPageSize.value,
    hasLocalSessionsBeyond(group.id, initialPageSize.value),
  )
  await loadSessions({ mode: 'reconcile', reason: 'project-deleted' })
  toast.success(t('ui.sidebar.projectDeleted', { count: result.deleted }))
}

/**
 * 重命名会话
 * 显示输入新名称的提示框，更新会话标题
 */
const handleRenameSession = async (session: Session) => {
  try {
    const result = await prompt(t('ui.sidebar.renameSessionTitle'), {
      placeholder: t('ui.sidebar.inputSessionName'),
      defaultValue: session.title
    })

    if (result) {
      const newTitle = result

      // 更新对话数据
      const updatedSession = {
        title: newTitle
      }

      // 调用 API 更新对话
      await apiService.updateSession(session.id, updatedSession)
      bumpLocalSidebarMutation()

      // 更新统一数据源中的标题
      sessionStore.updateSessionTitle(session.id, newTitle)

      toast.success(t('ui.sidebar.sessionRenamed'))
    }
  } catch (error) {
    console.error('重命名对话失败:', error)
    toast.error(t('ui.sidebar.renameSessionFailed'))
  }
}

/**
 * 删除会话
 * 显示确认删除的提示框，删除会话后从列表中移除
 */
const handleDeleteSession = async (session: Session) => {
  // 显示自定义删除确认对话框
  deleteSessionData.value = session
  deleteWorkspaceChecked.value = false
  deleteDialogVisible.value = true
}

/**
 * 确认删除会话
 */
const confirmDeleteSession = async () => {
  try {
    const session = deleteSessionData.value
    if (!session) return

    // 如果勾选了删除工作目录，进行二次确认
    if (deleteWorkspaceChecked.value) {
      const secondConfirm = await confirm(
        t('ui.sidebar.importantWarning'),
        t('ui.sidebar.workspaceDeleteWarning'),
        {
          type: 'error',
          confirmText: t('ui.sidebar.confirmDelete'),
          cancelText: t('common.cancel'),
          danger: true,
        }
      )

      if (!secondConfirm) {
        // 用户取消了二次确认，不执行删除
        return
      }
    }

    // 传递 deleteWorkspace 参数
    await apiService.deleteSession(session.id, deleteWorkspaceChecked.value)
    bumpLocalSidebarMutation()

    // 如果删除的是当前会话，自动切换到相邻会话
    if (currentSessionId.value === session.id) {
      router.replace({ name: 'Chat', params: { sessionId: NEW_SESSION_ID } })
    }
    sessionStore.removeSession(session.id)
    sessionStore.clearSidebarState(session.id)
    // 工作流 run 缓存随会话删除释放（内联卡片/审阅标签共用 store）
    workflowRunsStore.clearSession(session.id)
    toast.success(t('ui.sidebar.sessionDeleted'))

    // 关闭对话框
    deleteDialogVisible.value = false
    deleteSessionData.value = null
  } catch (error) {
    console.error('删除对话失败:', error)
    // 运行中禁止删除（后端 409 SESSION_STREAMING）：给出可操作的专用提示，而非笼统失败
    // 探测原生 AxiosError 形态（拦截器产物 ApiError/AuthError 无 response 字段），此处用类型化形状断言，运行时行为不变
    const axiosLike = error as { response?: { status?: number; data?: { code?: string } } } | undefined
    const status = axiosLike?.response?.status
    const code = axiosLike?.response?.data?.code
    if (status === 409 || code === 'SESSION_STREAMING') {
      toast.error(t('ui.sidebar.deleteSessionStreaming'))
    } else {
      toast.error(t('ui.sidebar.deleteSessionFailed'))
    }
  }
}

// 处理用户菜单命令
const handleUserMenuCommand = async (command: string) => {
  if (command === 'profile') {
    router.replace({ name: 'SystemSettings', params: { tab: 'profile' } })
  } else if (command === 'settings') {
    router.replace({ name: 'SystemSettings' })
  } else if (command === 'logout') {
    const confirmed = await confirm(t('ui.sidebar.logoutTitle'), t('ui.sidebar.logoutConfirm'), {
      type: 'warning',
      confirmText: t('common.ok'),
      cancelText: t('common.cancel')
    })
    if (confirmed) {
      // 等 Cookie 真正被服务端清掉再走：否则 /login 的反向守卫探到旧 Cookie
      // 会把用户又送进应用（免密模式本来就会自动进入，这里只修有密码场景的竞态）
      await authStore.logout()
      router.replace({ name: 'Login' })
    }
  }
}

// 初始化加载会话
watch(() => authStore.isAuthenticated, (isAuth) => {
  if (isAuth) {
    loadSessions()
  }
}, { immediate: true })
</script>

<style scoped>
/* 导航项角标（可升级插件数量）：浅底深字（方案 C），柔和、不抢眼 */
.nav-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 18px;
  height: 18px;
  padding: 0 5px;
  border-radius: 9px;
  background-color: #fee2e2;
  color: #dc2626;
  font-size: 10.5px;
  font-weight: 600;
  line-height: 1;
  flex-shrink: 0;
}

/* 分组头与子项共用同一套 hover 语义（色值与 .session-item-inactive:hover 一致） */
.group-header {
  color: var(--gd-color-text);
}

.group-header:hover {
  background-color: var(--gd-color-sidebar-bg-hover);
  color: var(--gd-color-sidebar-text-hover);
}

/* 拖拽排序：源分组半透明，落点高亮（与机器人侧栏一致） */
.group-header.is-dragging {
  opacity: 0.55;
}

.group-header.is-drop-target {
  background-color: var(--gd-color-sidebar-bg-active);
  color: var(--gd-color-sidebar-text-active);
}

/* 会话项样式 */
.session-item-inactive {
  color: var(--gd-color-text);
}

.session-item-inactive:hover {
  background-color: var(--gd-color-sidebar-bg-hover);
  color: var(--gd-color-sidebar-text-hover);
}

.session-item-active {
  background-color: var(--gd-color-sidebar-bg-active);
  color: var(--gd-color-sidebar-text-active);
}

/* 时间与 more 是互斥的流内项：切换用 display，不预留固定宽度。
   触屏 / 无 hover：选中行 more 常显、时间隐藏；其它行时间常显。 */
.session-time {
  display: inline-block;
}

.session-actions {
  display: none;
  /* 锁到标题行高（20px）：more 的点击区是 24px（16px 图标 + 8px padding），
     不锁高会在 hover 时把行撑高 4px。溢出部分落在行的 py-1.5 内。 */
  height: 1.25rem;
  align-items: center;
}

.session-item-active .session-time {
  display: none;
}

.session-item-active .session-actions {
  display: flex;
}

/* 有 hover（桌面）：所有行时间常显，hover 时时间隐藏、more 出现 */
@media (hover: hover) {
  .session-item-active .session-time {
    display: inline-block;
  }

  .session-item-active .session-actions {
    display: none;
  }

  .session-item:hover .session-time {
    display: none;
  }

  .session-item:hover .session-actions {
    display: flex;
  }
}

.session-action-trigger {
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 0.25rem;
  border-radius: 0.25rem;
  cursor: pointer;
  transition: background-color 0.2s ease;
}

.session-action-trigger:hover {
  background-color: rgba(0, 0, 0, 0.05);
}

.dark .session-action-trigger:hover {
  background-color: #383a40;
}

/* 空状态 */
.empty-state-icon {
  display: flex;
  align-items: center;
  justify-content: center;
}

/* 状态指示器样式 */
.status-indicator {
  display: flex;
  align-items: center;
  justify-content: center;
}

/* 与 PageHeader 的 h-10、ml-3 及 Windows 紧凑图标对齐，悬浮后可原地点击固定。 */
.sidebar-preview-header {
  display: flex;
  align-items: center;
  flex: 0 0 2.5rem;
  position: relative;
  z-index: 2;
  -webkit-app-region: no-drag;
}

.sidebar-preview-header :deep(.drag-region) {
  flex: 1;
  min-width: 0;
  -webkit-app-region: no-drag;
}

/* macOS：红绿灯按钮占左上角约 70px，标题行左侧留白避免遮挡 */
.mac-sidebar-title-padding {
  padding-left: 78px;
}

/* 颜色主题切换的滑动指示器（尺寸/位移由 measureThemeIndicator 注入） */
.theme-indicator {
  position: absolute;
  top: 2px;
  left: 0;
  border-radius: 4px;
  background-color: var(--gd-color-surface);
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08);
  pointer-events: none;
  transition:
    transform var(--gd-motion-duration-base) var(--gd-motion-ease-spring),
    width var(--gd-motion-duration-base) var(--gd-motion-ease-spring),
    height var(--gd-motion-duration-fast) ease,
    opacity var(--gd-motion-duration-fast) ease;
}

html.dark .theme-indicator {
  background-color: #3a3b3f;
}
</style>
