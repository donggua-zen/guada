<template>
  <div class="workspace-search">
    <GdInput ref="input" v-model="text" shape="pill" clearable class="search-field"
      :placeholder="t('chat.workspace.searchFileOrUrl')" :aria-label="t('chat.workspace.searchFileOrUrl')"
      autocomplete="off" :spellcheck="false" enterkeyhint="go" role="combobox" aria-autocomplete="list"
      :aria-expanded="!!query" :aria-controls="query ? listId : undefined"
      :aria-activedescendant="options.length ? `${listId}-${selected}` : undefined"
      @focus="expanded = true" @input="expanded = true" @click="expanded = true" @blur="expanded = false"
      @compositionstart="composing = true" @compositionend="composing = false" @keydown="onKeydown">
      <template #prefix><Search16Regular class="size-4" aria-hidden="true" /></template>
    </GdInput>

    <!-- 保持焦点在输入框内，点击结果时不能先触发 blur 把菜单卸掉。 -->
    <div v-if="query" class="search-results" @mousedown.prevent>
      <ul :id="listId" ref="list" role="listbox" :aria-label="t('chat.workspace.searchFileOrUrl')" :aria-busy="loading">
        <li v-for="(item, index) in options" :id="`${listId}-${index}`" :key="item.value"
          role="option" :aria-selected="index === selected" :title="item.value"
          @mousemove="selected = index" @click="open(item)">
          <template v-if="item.kind === 'url'">
            <Globe16Regular class="size-4 shrink-0" aria-hidden="true" />
            <span>{{ t('chat.workspace.visitUrl') }}</span>
            <span class="result-detail">{{ item.value }}</span>
          </template>
          <template v-else>
            <img :src="getFileIcon(item.name)" class="size-4 shrink-0" alt="" />
            <span class="result-name">{{ item.name }}</span>
            <span v-if="item.directory" class="result-detail">{{ item.directory }}</span>
          </template>
        </li>
      </ul>
      <div v-if="message" class="search-message" role="status">{{ t(message) }}</div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, useId, useTemplateRef, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { Globe16Regular, Search16Regular } from '@vicons/fluent';
import GdInput from '@/components/ui/GdInput.vue';
import { getFileIcon } from '@/composables/useFileIcon';
import { apiService } from '@/services/ApiService';
import { openInExternalBrowser, resolveWorkspaceAddress } from '@/utils/browserUtils';
import { baseNameOf } from '@/utils/localPath';
import { previewFile, previewUrl } from '@/utils/workspacePreview';

type Option = { kind: 'url'; value: string } | { kind: 'file'; value: string; name: string; directory: string };

const props = defineProps<{ sessionId: string }>();
const { t } = useI18n();
const listId = useId();
const input = useTemplateRef('input');
const list = useTemplateRef('list');
const text = ref('');
const expanded = ref(false);
const composing = ref(false);
const query = computed(() => expanded.value && !composing.value ? text.value.trim() : '');
const options = ref<Option[]>([]);
const selected = ref(0);
const message = ref('');
const loading = ref(false);
let submitWhenReady = false;

defineExpose({
  focus() {
    input.value?.focus();
    input.value?.select();
  },
});

function fileOption(path: string): Option {
  const name = baseNameOf(path);
  return { kind: 'file', value: path, name, directory: path.slice(0, -name.length) };
}

// 起始页按 sessionId 重建搜索框。改词、失焦、切会话及卸载都取消旧请求。
watch(query, (keyword, _, onCleanup) => {
  options.value = [];
  selected.value = 0;
  message.value = '';
  loading.value = false;
  submitWhenReady = false;
  if (!keyword) return;

  const address = resolveWorkspaceAddress(keyword);
  if (address) {
    options.value = [address.kind === 'url' ? address : fileOption(address.value)];
    return;
  }
  if (/^[a-z][\w+.-]*:\/\//i.test(keyword)) {
    message.value = 'chat.workspace.invalidUrl';
    return;
  }
  if (keyword.length > 256) {
    message.value = 'chat.workspace.fileQueryTooLong';
    return;
  }

  loading.value = true;
  message.value = 'chat.workspace.searchingFiles';
  const controller = new AbortController();
  const timer = setTimeout(async () => {
    const { signal } = controller;
    try {
      const { paths, truncated } = await apiService.searchWorkspaceFiles(props.sessionId, keyword, signal);
      if (signal.aborted) return;
      options.value = paths.map(fileOption);
      message.value = truncated ? 'chat.workspace.fileSearchLimited' : paths.length ? '' : 'chat.workspace.noMatchingFiles';
      if (submitWhenReady && options.value.length) open(options.value[0]);
    } catch {
      if (!signal.aborted) message.value = 'chat.workspace.fileSearchFailed';
    } finally {
      if (!signal.aborted) loading.value = false;
    }
  }, 180);
  onCleanup(() => {
    clearTimeout(timer);
    controller.abort();
  });
}, { flush: 'sync' });

function open(item: Option): void {
  expanded.value = false;
  if (item.kind === 'file') {
    void previewFile(item.value, props.sessionId);
  } else if (window.guadaMobile) {
    openInExternalBrowser(item.value);
  } else {
    void previewUrl(item.value);
  }
}

function onKeydown(event: KeyboardEvent): void {
  if (event.isComposing || composing.value || event.keyCode === 229 || !text.value.trim()) return;
  if (!['ArrowDown', 'ArrowUp', 'Enter', 'Escape'].includes(event.key)) return;
  if (event.key === 'Escape' && !expanded.value) return;
  event.preventDefault();
  event.stopPropagation();
  expanded.value = event.key !== 'Escape';
  if (!expanded.value) return;

  const count = options.value.length;
  if (event.key === 'Enter') {
    // 快速输入后立刻回车，只为本次查询保留打开首项的意图。
    if (loading.value) submitWhenReady = true;
    else if (count) open(options.value[selected.value]);
  } else if (count) {
    selected.value = (selected.value + (event.key === 'ArrowDown' ? 1 : -1) + count) % count;
    list.value?.children[selected.value]?.scrollIntoView?.({ block: 'nearest' });
  }
}
</script>

<style scoped>
.workspace-search {
  position: relative;
  margin: 0 8px 28px;
}

.search-field {
  height: 46px;
  padding-inline: 16px;
  border-color: var(--gd-color-surface-border);
  box-shadow: 0 3px 12px rgb(0 0 0 / 5%);
}

.search-field:focus-within {
  border-color: var(--gd-color-field-focus-border);
}

.search-results {
  position: absolute;
  z-index: 1;
  inset: calc(100% + 6px) 0 auto;
  /* 六行结果 + 上下内边距与描边，避免面板底部只露出半行。 */
  max-height: min(226px, 50vh);
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 4px;
  border: 1px solid var(--gd-color-surface-border);
  border-radius: var(--gd-size-surface-radius);
  background: var(--gd-color-surface);
  box-shadow: 0 4px 16px rgb(0 0 0 / 10%);
  color: var(--gd-color-text);
  font-size: 13px;
  line-height: 20px;
}

.search-results li {
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 36px;
  padding: 6px 12px;
  border-radius: 8px;
  cursor: pointer;
}

.search-results li[aria-selected="true"] {
  background: var(--gd-color-field-option-bg-hover);
}

.result-name,
.result-detail {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.result-name {
  flex-shrink: 0;
  max-width: 56%;
}

.result-name:last-child {
  max-width: calc(100% - 26px);
}

.result-detail,
.search-message {
  color: var(--gd-color-text-gray);
  font-size: 12px;
}

.search-message {
  padding: 8px 12px;
}
</style>
