<template>
  <section class="min-w-0 text-(--gd-color-text)">
    <h3 class="mb-3 text-sm font-semibold">{{ t('settings.notificationSound.title') }}</h3>
    <div class="@container divide-y divide-(--gd-color-surface-border) overflow-hidden rounded-xl border border-(--gd-color-border) bg-(--gd-color-surface) text-base">
      <div class="flex items-center justify-between gap-4 px-4 py-3.5">
        <div class="flex min-w-0 flex-col gap-1">
          <span>{{ t('settings.notificationSound.enable') }}</span>
          <span class="text-xs text-(--gd-color-text-gray)">{{ t('settings.notificationSound.enableDesc') }}</span>
        </div>
        <GdSwitch v-model="settings.enabled" :aria-label="t('settings.notificationSound.enable')" />
      </div>

      <template v-if="settings.enabled">
        <div
          v-for="field in soundFields"
          :key="field.key"
          class="grid grid-cols-1 items-center gap-2 px-4 py-3.5 @lg:grid-cols-[1fr_18rem] @lg:gap-4"
        >
          <span>{{ field.label }}</span>
          <div class="flex flex-wrap items-center justify-end gap-2">
            <GdSelect v-model="settings[field.key]" :options="soundOptions" :aria-label="field.label" class="grow basis-40" />
            <GdButton
              class="shrink-0"
              :disabled="settings.volume === 0"
              :aria-label="t('settings.notificationSound.previewLabel', { sound: field.label })"
              @click="playPreview(settings[field.key])"
            >
              <template #icon><Play16Regular class="size-4" aria-hidden="true" /></template>
              {{ t('settings.notificationSound.preview') }}
            </GdButton>
          </div>
        </div>

        <label class="grid grid-cols-1 items-center gap-2 px-4 py-3.5 @lg:grid-cols-[1fr_18rem] @lg:gap-4">
          <span>{{ t('settings.notificationSound.volume') }}</span>
          <span class="flex min-w-0 items-center gap-2">
            <GdSlider v-model="settings.volume" class="flex-1" :min="0" :max="100" :step="1" :show-tooltip="false" />
            <span class="w-12 text-right text-sm tabular-nums" aria-hidden="true">{{ settings.volume }}%</span>
          </span>
        </label>

        <div class="grid grid-cols-1 items-center gap-2 px-4 py-3.5 @lg:grid-cols-[1fr_18rem] @lg:gap-4">
          <div class="flex min-w-0 flex-col gap-1">
            <span>{{ t('settings.notificationSound.mode') }}</span>
            <span class="text-xs text-(--gd-color-text-gray)">
              {{ t(`settings.notificationSound.modeDescriptions.${settings.mode}`) }}
            </span>
          </div>
          <GdSelect v-model="settings.mode" :options="modeOptions" :aria-label="t('settings.notificationSound.mode')" />
        </div>

        <div v-for="event in SOUND_EVENTS" :key="event" class="flex items-center justify-between gap-4 px-4 py-3.5">
          <span class="min-w-0">{{ t(`settings.notificationSound.events.${event}`) }}</span>
          <GdSwitch v-model="settings.events[event]" :aria-label="t(`settings.notificationSound.events.${event}`)" />
        </div>
      </template>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { Play16Regular } from '@vicons/fluent'
import GdButton from '@/components/ui/GdButton.vue'
import GdSelect from '@/components/ui/GdSelect.vue'
import GdSlider from '@/components/ui/GdSlider.vue'
import GdSwitch from '@/components/ui/GdSwitch.vue'
import { toast } from '@/components/ui/toastService'
import { useNotificationSound, SOUND_IDS, SOUND_MODES, SOUND_EVENTS, type SoundId } from '@/composables/useNotificationSound'

const { t } = useI18n()
const { settings, preview } = useNotificationSound()

const soundFields = computed(() => [
  { key: 'sound', label: t('settings.notificationSound.sound') },
  { key: 'askSound', label: t('settings.notificationSound.askSound') },
] as const)
const soundOptions = computed(() => SOUND_IDS.map(value => ({
  value, label: t(`settings.notificationSound.sounds.${value}`),
})))
const modeOptions = computed(() => SOUND_MODES.map(value => ({
  value, label: t(`settings.notificationSound.modes.${value}`),
})))

async function playPreview(id: SoundId) {
  if (!settings.value.enabled || settings.value.volume === 0) return
  const played = await preview(id).catch(() => false)
  if (!played) toast.error(t('settings.notificationSound.previewFailed'))
}
</script>
