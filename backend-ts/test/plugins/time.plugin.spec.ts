import { Test, TestingModule } from '@nestjs/testing';
import { TimePlugin } from '../../src/modules/plugins/builtins/time.plugin';

describe('TimePlugin', () => {
  let plugin: TimePlugin;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [TimePlugin],
    }).compile();

    plugin = module.get<TimePlugin>(TimePlugin);
  });

  it('should be defined', () => {
    expect(plugin).toBeDefined();
  });

  it('should have correct manifest', () => {
    expect(plugin.manifest.id).toBe('time');
    // manifest 使用 NLS key，由 NlsService 按 locale 解析
    expect(plugin.manifest.name).toBe('%time.name%');
    expect(plugin.manifest.description).toBe('%time.description%');
    expect(plugin.manifest.category).toBe('core');
  });

  it('should define onLoad method', () => {
    expect(plugin.onLoad).toBeDefined();
  });

  it('registers the time-context reminder provider and no prompt section', async () => {
    const registerTurnReminderProvider = jest.fn();
    const registerPrompt = jest.fn();
    const registerTool = jest.fn();
    const api = {
      registerNls: jest.fn(),
      registerToolKit: () => ({ registerTool, registerPrompt }),
      registerTurnReminderProvider,
    } as any;

    await plugin.onLoad(api);

    expect(registerPrompt).not.toHaveBeenCalled();
    expect(registerTurnReminderProvider).toHaveBeenCalledTimes(1);
    expect(registerTurnReminderProvider.mock.calls[0][0]).toMatchObject({
      id: 'time-context',
      order: 120,
    });
  });

  describe('getTimeString', () => {
    it('should return full format by default', () => {
      // Access private method via prototype
      const result = (plugin as any).getTimeString({});
      expect(typeof result).toBe('string');
      expect(result).toContain('[Current time details]');
      expect(result).toContain('Date:');
      expect(result).toContain('Weekday:');
      expect(result).toContain('Time:');
      expect(result).toContain('Timezone:');
      expect(result).toContain('Timestamp:');
    });

    it('should return ISO format when format=iso', () => {
      const result = (plugin as any).getTimeString({ format: 'iso' });
      expect(result).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
    });

    it('should return locale format when format=locale', () => {
      const result = (plugin as any).getTimeString({ format: 'locale' });
      expect(typeof result).toBe('string');
      expect(result.length).toBeGreaterThan(0);
    });

    it('should support timezone parameter', () => {
      const result = (plugin as any).getTimeString({ timezone: 'Asia/Tokyo', format: 'iso' });
      expect(result).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
    });

    it('should handle invalid timezone gracefully', () => {
      // 无效时区在 full 格式下会触发 RangeError（toLocaleDateString 校验）
      expect(() => (plugin as any).getTimeString({ timezone: 'Invalid/Zone' }))
        .toThrow(RangeError);
    });
  });
});
