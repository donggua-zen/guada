import { describe, expect, it } from 'vitest';
import { parseNewAssistantConversationCommand } from './newAssistantConversationCommand';

describe('parseNewAssistantConversationCommand', () => {
  it('仅 /new', () => {
    expect(parseNewAssistantConversationCommand('/new')).toEqual({});
    expect(parseNewAssistantConversationCommand('  /NEW  ')).toEqual({});
  });

  it('命令后的文字作为第一条消息', () => {
    expect(parseNewAssistantConversationCommand('/new 你好')).toEqual({
      text: '你好',
    });
    expect(parseNewAssistantConversationCommand('  /new 帮我总结今天的工作  ')).toEqual({
      text: '帮我总结今天的工作',
    });
  });

  it('支持多行首条消息', () => {
    expect(
      parseNewAssistantConversationCommand('/new 第一行\n第二行'),
    ).toEqual({ text: '第一行\n第二行' });
  });

  it('不是完整命令时不命中', () => {
    expect(parseNewAssistantConversationCommand('/newer')).toBeNull();
    expect(parseNewAssistantConversationCommand('请执行 /new')).toBeNull();
    expect(parseNewAssistantConversationCommand('前缀 /new 你好')).toBeNull();
    expect(parseNewAssistantConversationCommand('')).toBeNull();
    expect(parseNewAssistantConversationCommand(undefined)).toBeNull();
  });
});
