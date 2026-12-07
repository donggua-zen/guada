import { isVisibleToAgent } from './agent-visibility';

describe('isVisibleToAgent', () => {
  it('未声明作用域时全局可见', () => {
    expect(isVisibleToAgent(undefined, 'guada-purge', null)).toBe(true);
    expect(isVisibleToAgent([], 'guada-purge', 'assistant-agent')).toBe(true);
  });

  it('self 只匹配本插件注册的智能体', () => {
    expect(isVisibleToAgent(['self'], 'guada-purge', 'plugin-guada-purge-leader')).toBe(
      true,
    );
    expect(isVisibleToAgent(['self'], 'guada-purge', 'assistant-agent')).toBe(false);
    expect(isVisibleToAgent(['self'], 'guada-purge', null)).toBe(false);
  });

  it('显式智能体 id 精确匹配', () => {
    expect(
      isVisibleToAgent(['assistant-agent'], 'guada-purge', 'assistant-agent'),
    ).toBe(true);
    expect(
      isVisibleToAgent(['assistant-agent'], 'guada-purge', 'code-analyst'),
    ).toBe(false);
  });

  it('限定作用域但无智能体上下文时 fail-closed', () => {
    expect(isVisibleToAgent(['assistant-agent'], 'guada-purge', undefined)).toBe(
      false,
    );
  });
});
