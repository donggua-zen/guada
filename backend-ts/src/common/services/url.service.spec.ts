import { UrlService } from './url.service';

const ENV_KEYS = ['BASE_URL', 'STATIC_URL', 'UPLOAD_URL_PREFIX', 'AGENTS_URL_PREFIX'] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));

beforeEach(() => {
  for (const key of ENV_KEYS) delete process.env[key];
});
afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

describe('UrlService.toResourceAbsoluteUrl', () => {
  it.each([
    ['plugins/default-assistant/assets/images/avatar.jpg', '/api/v1/plugins/default-assistant/assets/images/avatar.jpg'],
    ['agents/custom/avatar.png', '/agents/custom/avatar.png'],
    ['uploads/avatars/user.jpg', '/uploads/avatars/user.jpg'],
    ['static/images/default.jpg', '/static/images/default.jpg'],
    ['legacy/avatar.jpg', '/uploads/legacy/avatar.jpg'],
  ])('把 %s 转为公开地址，重复转换不变', (source, expected) => {
    const urls = new UrlService();
    const result = urls.toResourceAbsoluteUrl(source);
    expect(result).toBe(expected);
    expect(urls.toResourceAbsoluteUrl(result)).toBe(expected);
  });

  it.each([
    '/api/v1/plugins/default-assistant/assets/avatar.jpg',
    'api/v1/plugins/default-assistant/assets/avatar.jpg',
    '/api/v1/plugins/default-assistant/assets/avatar.jpg?rev=abc',
  ])('已转换的插件 API 路径 %s 不落入 uploads 兜底', source => {
    const urls = new UrlService();
    expect(urls.toResourceAbsoluteUrl(source)).toBe(`/${source.replace(/^\//, '')}`);
  });

  it('自定义静态/上传/智能体前缀重复转换时保持幂等', () => {
    process.env.STATIC_URL = '/resources/static';
    process.env.UPLOAD_URL_PREFIX = '/media/uploads';
    process.env.AGENTS_URL_PREFIX = '/media/agents';
    const urls = new UrlService();
    for (const [raw, expected] of [
      ['static/a.png', '/resources/static/a.png'],
      ['uploads/a.png', '/media/uploads/a.png'],
      ['agents/a/avatar.png', '/media/agents/a/avatar.png'],
    ]) {
      expect(urls.toResourceAbsoluteUrl(raw)).toBe(expected);
      expect(urls.toResourceAbsoluteUrl(expected)).toBe(expected);
    }
  });

  it('有后端基础地址时，raw 与公开路径得到同一个绝对地址', () => {
    process.env.BASE_URL = 'http://localhost:3000';
    const urls = new UrlService();
    const expected = 'http://localhost:3000/api/v1/plugins/p/assets/avatar.png';
    expect(urls.toResourceAbsoluteUrl('plugins/p/assets/avatar.png')).toBe(expected);
    expect(urls.toResourceAbsoluteUrl('/api/v1/plugins/p/assets/avatar.png')).toBe(expected);
    expect(urls.toResourceAbsoluteUrl(expected)).toBe(expected);
  });

  it.each(['https://cdn.example.com/a.jpg', 'HTTP://example.com/a.jpg', 'data:image/png;base64,QUJD', 'blob:http://localhost/id', ''])('外部或内存资源不改写：%s', source => {
    expect(new UrlService().toResourceAbsoluteUrl(source)).toBe(source);
  });

  it('只识别完整前缀，未知的旧相对路径继续按上传资源处理', () => {
    process.env.AGENTS_URL_PREFIX = '/media/agents';
    const urls = new UrlService();
    expect(urls.toResourceAbsoluteUrl('/media/agents-backup/a.png')).toBe('/uploads/media/agents-backup/a.png');
    expect(urls.toResourceAbsoluteUrl('api/v1/plugins-backup/p/avatar.png')).toBe('/uploads/api/v1/plugins-backup/p/avatar.png');
  });
});
