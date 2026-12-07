import { FeishuAppRegistrationService } from './feishu-app-registration.service';

function response(body: Record<string, unknown>, ok = true, status = 200) {
  return {
    ok,
    status,
    text: async () => JSON.stringify(body),
  } as any;
}

describe('FeishuAppRegistrationService', () => {
  let service: FeishuAppRegistrationService;
  let fetchMock: jest.SpyInstance;

  beforeEach(() => {
    service = new FeishuAppRegistrationService();
    fetchMock = jest.spyOn(globalThis, 'fetch' as any);
  });

  afterEach(() => {
    fetchMock.mockRestore();
  });

  it('begin → poll 成功返回凭据与 owner open_id', async () => {
    fetchMock.mockImplementation(async (_url: any, init: any) => {
      const action = new URLSearchParams(String(init?.body ?? '')).get('action');
      if (action === 'init') return response({});
      if (action === 'begin') {
        return response({
          device_code: 'fe_device_1',
          verification_uri_complete: 'https://open.feishu.cn/page/cli?user_code=ABCD',
          expires_in: 300,
          interval: 5,
        });
      }
      if (action === 'poll') {
        return response({
          client_id: 'cli_test',
          client_secret: 'secret_test',
          user_info: { open_id: 'ou_owner', tenant_brand: 'feishu' },
        });
      }
      return response({}, false, 400);
    });

    const began = await service.begin('feishu');
    expect(began.verificationUri).toContain('open.feishu.cn');
    expect(began.intervalMs).toBe(5000);

    const result = await service.poll(began.id);
    expect(result).toMatchObject({
      status: 'success',
      appId: 'cli_test',
      appSecret: 'secret_test',
      domain: 'feishu',
      ownerOpenId: 'ou_owner',
    });
  });

  it('poll 的 slow_down 会增加轮询间隔', async () => {
    fetchMock.mockImplementation(async (_url: any, init: any) => {
      const action = new URLSearchParams(String(init?.body ?? '')).get('action');
      if (action === 'init') return response({});
      if (action === 'begin') {
        return response({
          device_code: 'fe_device_2',
          verification_uri_complete: 'https://open.feishu.cn/page/cli?user_code=EFGH',
          expires_in: 300,
          interval: 5,
        });
      }
      return response({ error: 'slow_down' }, false, 400);
    });

    const began = await service.begin('feishu');
    const result = await service.poll(began.id);
    expect(result.status).toBe('slow_down');
    if (result.status === 'slow_down') {
      expect(result.intervalMs).toBeGreaterThan(5000);
    }
  });

  it('等待中的授权保持 pending', async () => {
    fetchMock.mockImplementation(async (_url: any, init: any) => {
      const action = new URLSearchParams(String(init?.body ?? '')).get('action');
      if (action === 'init') return response({});
      if (action === 'begin') {
        return response({
          device_code: 'fe_device_3',
          verification_uri_complete: 'https://open.feishu.cn/page/cli?user_code=IJKL',
          expires_in: 300,
          interval: 5,
        });
      }
      return response({ error: 'authorization_pending' }, false, 400);
    });

    const began = await service.begin('feishu');
    const result = await service.poll(began.id);
    expect(result.status).toBe('pending');
  });
});
