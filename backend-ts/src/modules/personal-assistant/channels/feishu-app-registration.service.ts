import { Injectable, Logger } from '@nestjs/common';
import * as crypto from 'node:crypto';

export interface FeishuRegistrationSession {
  id: string;
  deviceCode: string;
  /** 前端展示的授权链接（可渲染为二维码） */
  verificationUri: string;
  domain: 'feishu' | 'lark';
  intervalMs: number;
  expiresAt: number;
}

export type FeishuRegistrationPollResult =
  | {
      status: 'pending' | 'slow_down';
      intervalMs: number;
      domainSwitched?: boolean;
    }
  | {
      status: 'success';
      appId: string;
      appSecret: string;
      domain: 'feishu' | 'lark';
      ownerOpenId?: string;
    }
  | {
      status: 'access_denied' | 'expired_token' | 'error';
      error?: string;
    };

interface PendingRegistration extends FeishuRegistrationSession {
  /** Lark 品牌切换后使用的账号域名 */
  accountsBase: string;
}

const FEISHU_ACCOUNTS = 'https://accounts.feishu.cn';
const LARK_ACCOUNTS = 'https://accounts.larksuite.com';

/**
 * 飞书「一键建应用」设备码注册（RFC 8628）。
 *
 * 这是飞书官方 CLI 使用的 App Registration Device Flow：
 *   init → begin → poll，用户扫码/打开链接确认后返回 client_id/client_secret，
 *   飞书后台会按 PersonalAgent 模板自动开通 Bot、IM scope、事件订阅与长连接。
 *
 * 端点属于开放平台未公开文档化的能力，企业策略可能拦截；调用方需要提供
 * 手动填写 App ID/Secret 的兜底。
 */
@Injectable()
export class FeishuAppRegistrationService {
  private readonly logger = new Logger(FeishuAppRegistrationService.name);
  private readonly pending = new Map<string, PendingRegistration>();

  async begin(domain: 'feishu' | 'lark' = 'feishu'): Promise<FeishuRegistrationSession> {
    this.cleanupExpired();
    const accountsBase = domain === 'lark' ? LARK_ACCOUNTS : FEISHU_ACCOUNTS;

    // init 为环境探测，失败不阻断 begin（不同租户/版本可能不支持）
    await this.call(accountsBase, { action: 'init' }).catch(() => undefined);

    const payload = await this.call(accountsBase, {
      action: 'begin',
      archetype: 'PersonalAgent',
      auth_method: 'client_secret',
      request_user_info: 'open_id tenant_brand',
    });

    const deviceCode = String(payload.device_code ?? '');
    const verificationUri = String(
      payload.verification_uri_complete ??
        payload.verification_uri ??
        payload.verification_url ??
        '',
    );
    if (!deviceCode || !verificationUri) {
      throw new Error(
        `飞书注册响应缺少 device_code/verification_uri: ${JSON.stringify(payload).slice(0, 500)}`,
      );
    }
    const expiresIn = Number(payload.expires_in) || 300;
    const intervalMs = (Number(payload.interval) || 5) * 1000;
    const id = crypto.randomUUID();
    const session: PendingRegistration = {
      id,
      deviceCode,
      verificationUri,
      domain,
      intervalMs,
      expiresAt: Date.now() + expiresIn * 1000,
      accountsBase,
    };
    this.pending.set(id, session);
    return {
      id,
      deviceCode,
      verificationUri,
      domain,
      intervalMs,
      expiresAt: session.expiresAt,
    };
  }

  async poll(sessionId: string): Promise<FeishuRegistrationPollResult> {
    const session = this.pending.get(sessionId);
    if (!session) return { status: 'expired_token' };
    if (Date.now() >= session.expiresAt) {
      this.pending.delete(sessionId);
      return { status: 'expired_token' };
    }

    let payload: Record<string, any>;
    try {
      payload = await this.call(session.accountsBase, {
        action: 'poll',
        device_code: session.deviceCode,
      });
    } catch (err: any) {
      const detail = err?.payload ?? err?.message ?? String(err);
      const error = String(payloadErrorCode(detail) ?? detail);
      if (error === 'authorization_pending') {
        return { status: 'pending', intervalMs: session.intervalMs };
      }
      if (error === 'slow_down') {
        session.intervalMs = Math.min(session.intervalMs + 5000, 60000);
        return { status: 'slow_down', intervalMs: session.intervalMs };
      }
      if (error === 'access_denied') {
        this.pending.delete(sessionId);
        return { status: 'access_denied' };
      }
      if (error === 'expired_token') {
        this.pending.delete(sessionId);
        return { status: 'expired_token' };
      }
      this.logger.warn(`[assistant-feishu] 注册轮询失败: ${error}`);
      return { status: 'error', error };
    }

    const errorCode = payloadErrorCode(payload);
    const resolvedClientId = payload.client_id ?? payload.app_id;
    if (errorCode === 'authorization_pending' || !resolvedClientId) {
      if (errorCode === 'slow_down') {
        session.intervalMs = Math.min(session.intervalMs + 5000, 60000);
        return { status: 'slow_down', intervalMs: session.intervalMs };
      }
      // 品牌切换：飞书入口扫码后落到 Lark 租户时，后续轮询改用 larksuite
      const tenantBrand = String(
        payload.user_info?.tenant_brand ?? payload.tenant_brand ?? '',
      );
      if (
        tenantBrand === 'lark' &&
        !payload.client_secret &&
        session.domain !== 'lark'
      ) {
        session.domain = 'lark';
        session.accountsBase = LARK_ACCOUNTS;
        return {
          status: 'pending',
          intervalMs: session.intervalMs,
          domainSwitched: true,
        };
      }
      if (errorCode && errorCode !== 'authorization_pending') {
        if (errorCode === 'access_denied') {
          this.pending.delete(sessionId);
          return { status: 'access_denied' };
        }
        if (errorCode === 'expired_token') {
          this.pending.delete(sessionId);
          return { status: 'expired_token' };
        }
        return { status: 'error', error: errorCode };
      }
      return { status: 'pending', intervalMs: session.intervalMs };
    }

    const appId = String(resolvedClientId);
    const appSecret = String(payload.client_secret ?? payload.app_secret ?? '');
    if (!appSecret) {
      return { status: 'error', error: '飞书未返回 client_secret' };
    }
    this.pending.delete(sessionId);
    return {
      status: 'success',
      appId,
      appSecret,
      domain: session.domain,
      ownerOpenId:
        typeof payload.user_info?.open_id === 'string'
          ? payload.user_info.open_id
          : undefined,
    };
  }

  private cleanupExpired(): void {
    const now = Date.now();
    for (const [id, session] of this.pending) {
      if (session.expiresAt <= now) this.pending.delete(id);
    }
  }

  private async call(
    accountsBase: string,
    body: Record<string, string>,
  ): Promise<Record<string, any>> {
    const response = await fetch(`${accountsBase}/oauth/v1/app/registration`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: new URLSearchParams(body).toString(),
      signal: AbortSignal.timeout(20_000),
    });
    const text = await response.text();
    let json: Record<string, any> = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = { raw: text };
    }
    if (!response.ok) {
      const err: any = new Error(
        `飞书注册接口 HTTP ${response.status}: ${text.slice(0, 300)}`,
      );
      err.payload = json;
      throw err;
    }
    return json;
  }
}

/** 从飞书错误响应里提取 error/code 字段（不同版本字段名不一致） */
function payloadErrorCode(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const record = payload as Record<string, any>;
  const value =
    record.error ??
    record.error_code ??
    record.code ??
    record.error_description ??
    record.message;
  if (typeof value !== 'string') return null;
  const known = [
    'authorization_pending',
    'slow_down',
    'access_denied',
    'expired_token',
  ];
  return known.find((k) => value.includes(k)) ?? value;
}
