<template>
    <div class="community-panel flex min-w-0 flex-col gap-6">
        <section>
            <div class="mb-4 flex flex-wrap items-center gap-x-3 gap-y-1">
                <h3 class="flex items-center gap-2 text-base font-semibold">
                    <PeopleCommunity20Regular class="size-5" aria-hidden="true" />
                    {{ t('settings.system.community.joinCommunity') }}
                </h3>
                <span class="text-xs text-(--gd-color-text-gray)">{{ t('settings.system.community.previewHint') }}</span>
            </div>
            <div class="channel-list">
                <div v-for="(channel, index) in channels" :key="channel.image" class="channel">
                    <button type="button" class="channel-image" @click="viewer.open(cardImages, index)">
                        <img :src="channel.image" :alt="channel.label" width="732" height="1050" />
                    </button>
                    <GdButton text size="small" @click="channel.action">
                        <template #icon><component :is="channel.icon" aria-hidden="true" /></template>
                        {{ channel.actionText }}
                    </GdButton>
                </div>
                <div class="channel">
                    <a class="channel-image" :href="sponsorUrl" target="_blank" rel="noopener noreferrer"
                        @click.prevent="openLink(sponsorUrl)">
                        <img :src="sponsorCard" :alt="t('settings.system.community.sponsorScan')" width="732" height="1050" />
                    </a>
                    <GdButton text size="small" @click="openLink(sponsorUrl)">
                        <template #icon><Heart16Regular aria-hidden="true" /></template>
                        {{ t('settings.system.community.sponsorAction') }}
                    </GdButton>
                </div>
            </div>
        </section>

        <div class="overflow-hidden rounded-xl border border-(--gd-color-border) bg-(--gd-color-surface)">
            <div class="community-row">
                <h3 class="flex items-center gap-2 text-sm font-medium">
                    <ChatHelp20Regular class="size-5" aria-hidden="true" />
                    {{ t('settings.system.community.feedback') }}
                </h3>
                <div class="flex flex-wrap gap-1.5">
                    <GdButton v-for="repo in issueTrackers" :key="repo.url" size="small" @click="openLink(`${repo.url}/issues`)">
                        {{ repo.name }} Issues <ArrowUpRight16Regular class="ml-1 size-4" aria-hidden="true" />
                    </GdButton>
                </div>
            </div>
            <div class="community-row border-t border-(--gd-color-border)">
                <h3 class="flex items-center gap-2 text-sm font-medium">
                    <Star20Regular class="size-5" aria-hidden="true" />
                    {{ t('settings.system.community.starPrompt') }}
                </h3>
                <div class="flex flex-wrap gap-1.5">
                    <GdButton v-for="repo in repositories" :key="repo.url" size="small" @click="openLink(repo.url)">
                        {{ repo.name }} <ArrowUpRight16Regular class="ml-1 size-4" aria-hidden="true" />
                    </GdButton>
                </div>
            </div>
        </div>
    </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import {
    ArrowUpRight16Regular, ChatHelp20Regular, Copy16Regular, Heart16Regular,
    PeopleCommunity20Regular, Star20Regular,
} from '@vicons/fluent'
import GdButton from '@/components/ui/GdButton.vue'
import { toast } from '@/components/ui/toastService'
import { useImageViewerStore } from '@/stores/imageViewer'
import { openExternalBrowserTarget } from '@/utils/browserUtils'
import { writeTextToClipboard } from '@/utils/clipboard'
// 与仓库 README 共用社区票卡，打包时 Vite 会生成带内容哈希的资源地址。
import qqCard from '../../../../images/community/qq.png'
import wechatGroupCard from '../../../../images/community/wechat-group.png'
import wechatOfficialCard from '../../../../images/community/wechat-official.png'
import sponsorCard from '../../../../images/community/afdian.png'

const { t } = useI18n()
const viewer = useImageViewerStore()
const sponsorUrl = 'https://afdian.com/a/guada'
const qqGroup = '1047993501'
const officialAccount = '冬瓜编程实验室'
const wechatGroupUrl = 'https://wxhm.dingd.cn/q/ifa4qwg7df'
const issueTrackers = [
    { name: 'Gitee', url: 'https://gitee.com/zhendongdong/guada_ai' },
    { name: 'GitHub', url: 'https://github.com/donggua-zen/guada' },
]
const repositories = [...issueTrackers, { name: 'GitCode', url: 'https://gitcode.com/donggua_sherlock/GuaDaAI' }]

const channels = computed(() => [
    {
        image: qqCard, icon: Copy16Regular,
        label: t('settings.system.community.qqGroup', { number: qqGroup }),
        actionText: t('settings.system.community.copyGroup'),
        action: () => copy(qqGroup),
    },
    {
        image: wechatGroupCard, icon: ArrowUpRight16Regular,
        label: t('settings.system.community.wechatGroup'),
        actionText: t('settings.system.community.joinGroup'),
        action: () => openLink(wechatGroupUrl),
    },
    {
        image: wechatOfficialCard, icon: Copy16Regular,
        label: t('settings.system.community.officialAccount', { name: officialAccount }),
        actionText: t('settings.system.community.copyAccount'),
        action: () => copy(officialAccount),
    },
])
const cardImages = computed(() => channels.value.map(channel => channel.image))

async function copy(text: string) {
    if (await writeTextToClipboard(text)) toast.success(t('common.copySuccess'))
    else toast.error(t('common.copyFailed'))
}

async function openLink(url: string) {
    const result = await openExternalBrowserTarget({ kind: 'url', value: url })
    if (!result.success) toast.error(t('settings.system.community.openFailed', { url }))
}
</script>

<style scoped>
.community-panel {
    container-type: inline-size;
    color: var(--gd-color-text);
}
.channel-list {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    row-gap: 16px;
}
.channel {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 6px;
    min-width: 0;
}
.channel-image {
    width: min(calc(100% - 12px), 196px);
    border-radius: 16px;
}
button.channel-image { cursor: zoom-in; }
.channel-image img { display: block; width: 100%; height: auto; }
.community-panel :focus-visible { outline: 2px solid var(--gd-color-primary); outline-offset: 3px; }
.community-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    padding: 12px 16px;
    gap: 8px;
}
/* 新设备未完成引导时，最末行的仓库入口应能滚到右下角悬浮按钮上方。 */
:global(body:has(.guide-fab) .community-panel) { padding-bottom: 56px; }
@container (max-width: 640px) {
    .channel-list { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@container (max-width: 540px) {
    .community-row { flex-direction: column; align-items: flex-start; }
}
</style>
