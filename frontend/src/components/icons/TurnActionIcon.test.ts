// @vitest-environment jsdom
import preview from '../../../previews/turn-actions/icons.js?raw';
import { describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { nextTick } from 'vue';
import TurnActionIcon from './TurnActionIcon.vue';
import MessageActions from '../chat/message-item/MessageActions.vue';

vi.mock('vue-i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));

const names = ['copy', 'regenerate', 'branch', 'more', 'usage', 'clock', 'speaker', 'edit', 'delete'] as const;
function geometry(root: Element): unknown[] {
  return Array.from(root.children).map(el => ({
    tag: el.tagName,
    attrs: Array.from(el.attributes).map(attr => [attr.name, attr.value]).sort(([a], [b]) => a.localeCompare(b)),
    children: geometry(el),
  }));
}

function actions(props = {}) {
  return mount(MessageActions, {
    props: { isAssistant: true, isLast: true, allowGenerate: false, timeFull: '2026-12-12 15:22', timeFriendly: '15:22', ...props },
    global: {
      directives: { tooltip: {} },
      stubs: { teleport: true },
    },
  });
}

async function clickAction(wrapper: ReturnType<typeof actions>, name: string) {
  const icon = wrapper.get(`[data-turn-action-icon="${name}"]`).element;
  (icon.closest('button') ?? icon.parentElement!).dispatchEvent(new MouseEvent('click', { bubbles: true }));
  await nextTick();
}

describe('TurnActionIcon', () => {
  it.each(names)('%s matches the approved preview geometry and native size', name => {
    const wrapper = mount(TurnActionIcon, { props: { name }, attrs: { class: 'w-4 h-4' } });
    const rendered = wrapper.get('svg');
    expect(rendered.attributes()).toMatchObject({
      width: '16', height: '16', viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor',
      'stroke-width': '1.25', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', focusable: 'false',
    });
    expect(rendered.classes()).toContain('w-4');
    const body = preview.match(new RegExp(`${name}: \\{ label: '[^']*', body: '([^']*)'`))?.[1];
    expect(body).toBeTruthy();
    const reference = new DOMParser().parseFromString(`<svg xmlns="http://www.w3.org/2000/svg">${body}</svg>`, 'image/svg+xml').documentElement;
    expect(geometry(rendered.element)).toEqual(geometry(reference));
    wrapper.unmount();
  });
});

describe('MessageActions redrawn icons', () => {
  it('keeps assistant controls, metadata, copy and regenerate events', async () => {
    const wrapper = actions({ durationMs: 38800, tokenUsage: { promptTokens: 100, completionTokens: 20, totalTokens: 120 } });
    for (const name of ['copy', 'regenerate', 'branch', 'more', 'usage', 'clock']) {
      expect(wrapper.find(`[data-turn-action-icon="${name}"]`).exists()).toBe(true);
    }
    await clickAction(wrapper, 'copy');
    await clickAction(wrapper, 'regenerate');
    expect(wrapper.emitted('copy')).toHaveLength(1);
    expect(wrapper.emitted('regenerate')).toHaveLength(1);
    expect(wrapper.text()).toContain('15:22');
    wrapper.unmount();
  });

  it('preserves the more menu and delete command', async () => {
    const wrapper = actions();
    await clickAction(wrapper, 'more');
    expect(wrapper.find('[data-turn-action-icon="delete"]').exists()).toBe(true);
    await clickAction(wrapper, 'delete');
    expect(wrapper.emitted('delete')).toHaveLength(1);
    wrapper.unmount();
  });

  it('preserves user editing and hides assistant-only icons', async () => {
    const wrapper = actions({ isAssistant: false, allowGenerate: true });
    await clickAction(wrapper, 'edit');
    expect(wrapper.emitted('generate')).toHaveLength(1);
    for (const name of ['regenerate', 'branch', 'speaker', 'usage', 'clock']) {
      expect(wrapper.find(`[data-turn-action-icon="${name}"]`).exists()).toBe(false);
    }
    wrapper.unmount();
  });

  it('preserves branching spinner and disabled guard', async () => {
    const wrapper = actions();
    await clickAction(wrapper, 'branch');
    expect(wrapper.emitted('branch')).toHaveLength(1);
    await wrapper.setProps({ branchDisabled: true });
    const button = wrapper.get('[data-turn-action-icon="branch"]').element.closest('button')!;
    expect(button.disabled).toBe(true);
    button.click();
    expect(wrapper.emitted('branch')).toHaveLength(1);
    await wrapper.setProps({ branchDisabled: false, branching: true });
    expect(wrapper.find('[data-turn-action-icon="branch"]').exists()).toBe(false);
    expect(wrapper.find('svg.animate-spin').exists()).toBe(true);
    wrapper.unmount();
  });

  it('preserves read-aloud events and loading/playing waves', async () => {
    const wrapper = actions({ canSpeak: true });
    await clickAction(wrapper, 'speaker');
    expect(wrapper.emitted('speak')).toHaveLength(1);
    await wrapper.setProps({ speechPhase: 'loading' });
    expect(wrapper.find('[data-turn-action-icon="speaker"]').exists()).toBe(false);
    expect(wrapper.findAll('.read-aloud-bars.is-loading i')).toHaveLength(4);
    expect(wrapper.get('.read-aloud-button').attributes('aria-busy')).toBe('true');
    await wrapper.setProps({ speechPhase: 'playing' });
    expect(wrapper.findAll('.read-aloud-bars.is-playing i')).toHaveLength(5);
    await wrapper.setProps({ speechPhase: undefined });
    expect(wrapper.find('[data-turn-action-icon="speaker"]').exists()).toBe(true);
    wrapper.unmount();
  });
});
