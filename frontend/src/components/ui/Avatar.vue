<template>
    <div>
        <img v-if="avatarSrc && failedSrc !== avatarSrc" :key="avatarSrc" :src="avatarSrc" alt="Avatar" class="avatar-image w-full h-full"
            :class="{ 'rounded-full': props.round, 'rounded-lg': !props.round }" @error="onImageError" />
        <div v-else class="avatar-placeholder" :class="{
            'rounded-full': props.round,
            'rounded-lg': !props.round, 'avatar-user': props.type === 'user'
        }">
            <!-- 如果有名称且是 assistant 类型，显示首字 -->
            <span v-if="name && props.type === 'assistant'" class="avatar-text">
                {{ firstChar }}
            </span>
            <Person20Regular v-else-if="props.type === 'user'" class="w-[65%] h-[65%]" />
            <OpenAI v-else />
        </div>
    </div>
</template>
<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { Person20Regular } from '@vicons/fluent'
import { OpenAI } from '@/components/icons'

// Props 类型化
const props = defineProps<{
    src?: string | null;
    round?: boolean;
    type?: 'user' | 'assistant';
    full?: boolean;
    name?: string | null;  // 用于生成首字头像的名称
}>();

// URL 由资源接口统一提供；这里不追加时间戳，允许浏览器复用缓存。
const avatarSrc = computed((): string => props.src || '');
const failedSrc = ref<string | null>(null);

// 每个地址只尝试一次；换地址时恢复图片加载，不因旧地址失败永久停在占位图。
watch(avatarSrc, () => { failedSrc.value = null; }, { flush: 'sync' });

function onImageError(event: Event): void {
    // 图片按地址设 key，且校验当前地址：迟到的旧图片 error 不能隐藏新头像。
    const image = event.target;
    if (image instanceof HTMLImageElement && image.getAttribute('src') === avatarSrc.value) {
        failedSrc.value = avatarSrc.value;
    }
}

// 获取名称的第一个字符 - 类型化
const firstChar = computed((): string => {
    if (!props.name) return ''
    // 去除空格后取第一个字符
    const trimmed = props.name.trim()
    return trimmed ? trimmed.charAt(0) : ''
});

</script>
<style scoped>
.avatar-image {
    width: 100%;
    height: 100%;
    object-fit: cover;
}

.avatar-placeholder {
    width: 100%;
    height: 100%;
    /* border: 1px solid #d0d0d0; */
    display: flex;
    align-items: center;
    justify-content: center;
    background-color: #f5f5f5;
    color: #666;
    overflow: hidden;
    container-type: size;
}

.dark .avatar-placeholder {
    background-color: #374151;
    color: #d1d5db;
}

.avatar-placeholder.avatar-user {
    background-color: #999;
    color: #fff;
}

.avatar-text {
    font-size: 60cqw;
    font-weight: 600;
    color: #444;
    line-height: 1;
}

.dark .avatar-text {
    color: #e5e7eb;
}
</style>