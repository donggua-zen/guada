import {
  buildAssistantProactivePrompt,
  parseAssistantProactiveDecision,
} from './assistant-proactive.prompt';

describe('assistant proactive prompt/protocol', () => {
  it('builds hidden trigger content with protocol and trigger id', () => {
    const text = buildAssistantProactivePrompt({
      triggerId: 'apt_1',
      kind: 'schedule',
      title: 'Daily check',
      content: 'Check the deployment status',
    });
    expect(text).toContain('<assistant_proactive_trigger>');
    expect(text).toContain('trigger_id: apt_1');
    expect(text).toContain('Check the deployment status');
    expect(text).toContain('<assistant_proactive_protocol>');
    expect(text).toContain('<assistant_proactive decision="silent" />');
  });

  it('parses silent marker with whitespace/code fence/paired closing tag', () => {
    expect(
      parseAssistantProactiveDecision(
        '  <assistant_proactive decision="silent" /> \n',
      ),
    ).toEqual({ decision: 'silent' });
    expect(
      parseAssistantProactiveDecision(
        '```xml\n<assistant_proactive decision="silent"></assistant_proactive>\n```',
      ),
    ).toEqual({ decision: 'silent' });
    expect(parseAssistantProactiveDecision('')).toEqual({ decision: 'silent' });
  });

  it('treats remaining text with marker as notify', () => {
    expect(
      parseAssistantProactiveDecision(
        '<assistant_proactive decision="silent" />\nDeployment finished',
      ),
    ).toEqual({ decision: 'notify', message: 'Deployment finished' });
  });

  it('treats normal text as notify message', () => {
    expect(parseAssistantProactiveDecision('  Task finished.  ')).toEqual({
      decision: 'notify',
      message: 'Task finished.',
    });
  });
});
