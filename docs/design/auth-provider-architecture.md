---
status: current
verified: 2026-12-05
verified-at: 20de3d60
covers: backend-ts/src/modules/auth/
---

# 认证 provider 可插拔架构

> 把「怎么证明是你」从单账户实现里抽出来：本地账户是缺省实现，对接企业 SSO / OIDC
> 时换成另一个 provider，核心代码不改。形状照搬存储端口的注册表设计
> （见 [storage-port-architecture.md](storage-port-architecture.md)）。
> 本地账户本身的行为见 [single-account.md](single-account.md)。

## 一、分层

```
请求（HTTP / WebSocket / html-preview）
   │
   ▼
AuthenticatorService ─── 「请求 → 主体」的唯一裁决点
   │                      无凭据时是否放行只在这里判断一次
   ├─ SessionTokenService ── 会话令牌的签发与校验（所有 provider 共用）
   └─ AUTH_PROVIDER_PORT ─── 登录流程与身份来源（可替换）
        ├─ local  本地单账户：account.json + 可选密码（核心发货）
        └─ oidc   OIDC / OAuth2 授权码流程（核心发货）
        （外部包可注册任意名字）
```

三件事刻意分开，改动时请保持：

| 关注点 | 落点 | 可替换 |
|---|---|---|
| 登录流程与身份来源 | `AuthProviderPort` | 是，本篇的主题 |
| 会话令牌的签发与校验 | `SessionTokenService` | 否，所有 provider 共用 |
| 请求主体 | `AuthPrincipal`（取代「永远是单例账户」的 `request.user`） | — |

## 二、关键设计决定

### 1. 外部登录成功后仍签发本应用的令牌

令牌是自包含 JWT，要经三条通道传输：`Authorization: Bearer`、URL 里的 `?token=`
（图片与文件请求）、WebSocket 子协议。如果让 provider 自己决定令牌形态，
每换一种登录方式，这三条通道和四处校验点（HTTP 守卫、两个 WebSocket 网关、
html-preview）都要重做。所以无论怎么登录，
最后都由 `SessionTokenService` 签发同一种令牌，provider 只负责「认出这个人」。

代价是令牌仍然无法吊销（见「已知限制」）。

### 2. 「需要登录」由 provider 声明，不再等同于「设了密码」

抽出接口之前，「未设密码所以放行」这句话在 HTTP 守卫、事件 WebSocket、
认证服务、移动访问里各写了一遍。外部账号体系没有「设密码」这个概念，
所以这个判据改为 `AuthProviderPort.isAuthRequired()`，并且只在
`AuthenticatorService` 里判断一次；守卫、两个 WebSocket 网关、html-preview
的手写校验、移动访问的准入都只调用它。

### 3. 守卫全局注册，默认受保护

`AuthGuard` 以 `APP_GUARD` 注册在 `AuthModule` 里，所有控制器默认需要登录，
`@Public()` 是唯一的公开白名单。此前是逐个控制器挂载，新增控制器忘了挂就是公开的
（抽取时发现技能接口与插件市场安装接口正是如此）。业务模块不再 import
`AuthModule` 来做守卫 DI。

新增控制器时不需要做任何事；确实要公开的路由必须显式标 `@Public()`，
并想清楚它为什么可以匿名访问。

### 4. 指定了未注册的 provider 名字，启动失败

注册表 `createAuthProvider` 与存储驱动注册表有一处**有意差异**：
内置 fallback 只在解析结果就是内置缺省名（`local`）时生效。

存储那边指定了未注册的驱动会退回内置实现；鉴权不能这样——「静默退回本地账户」
等于把要求 SSO 的部署悄悄变成免密可进。所以 `GUADA_AUTH_PROVIDER` 指向
未注册的名字时容器编译失败，进程起不来。

### 5. 单用户模型：能登录 ≠ 应该拥有本实例

单账户没有数据归属，任何登录成功的人都拥有全部权限（shell、终端、文件）。
因此对接外部账号体系时，白名单是**必填项**，为空直接拒绝启动。
单用户模型下白名单内的账号都映射为本实例的唯一用户。

### 6. 旧令牌兼容

升级前签发的令牌载荷只有用户名，没有主体 id。`SessionTokenService` 仍把它
解析为本地账户主体，升级后已登录的用户不会被登出。

## 三、换登录方式怎么做

### 内置 provider

| 名字 | 登录方式 | 需要 | 装配位置 |
|---|---|---|---|
| `local`（缺省） | 账号密码，密码可选 | 无 | `AuthModule` |
| `oidc` | 跳转到外部登录页 | 下方环境变量 | `AuthModule` |

选择方式是一个环境变量，重启生效：

```bash
GUADA_AUTH_PROVIDER=oidc
```

OIDC 的配置项与含义见 `backend-ts/.env.example`，Docker 部署的透传见
`docker-compose.yml`。适配 Keycloak、Authentik、Casdoor、Logto、Authing、Auth0
等实现了 OIDC 发现文档的服务。

跳转流程：

```
登录页  POST /auth/authorize ──▶ 后端生成 state / PKCE / nonce，返回授权地址
   │  整页跳转到外部登录页（state 与「登录后跳回哪」记在 sessionStorage）
   ▼
外部体系登录成功，带 code + state 回到前端 /auth/callback
   │
   ▼
回调页  POST /auth/callback ──▶ 校验 state（一次性、限时）
                                  → 换令牌 → 校验 ID 令牌 → 过白名单
                                  → 签发本应用凭据（与 /auth/login 同形）
```

回调地址登记在外部体系里的是前端的回调页（如 `https://<host>/auth/callback`），
nginx 对非 API 路径回落到前端页面，所以这个地址能到达前端。

### 外部包接入步骤

1. **实现端口**（接口定义与注释见 `backend-ts/src/modules/auth/providers/auth-provider.port.ts`）：

```ts
export class LdapAuthProvider implements AuthProviderPort { /* … */ }
```

2. **注册**（在外部包自己的应用入口、Nest 容器创建之前）：

```ts
import { registerAuthProvider } from '.../modules/auth/providers/auth-provider-registry';

registerAuthProvider('ldap', () => new LdapAuthProvider(config));
```

3. **选择**：`GUADA_AUTH_PROVIDER=ldap`。

4. **跑契约测试**证明满足端口契约（唯一的等价性保证手段）：

```ts
runAuthProviderContract('ldap', { make, login });
```

契约文件在 `backend-ts/test/auth/contracts/auth-provider.contract.ts`，
内置的两种实现各有一份装配可以照抄。

> **实例共享契约**：同名 provider 只构造一次并缓存。跳转式登录会把待处理的
> state 存在实例内存里，构造多份会让「发起」和「回调」落在不同实例上。

### 依赖方向

```
外部产品入口 ──依赖──▶ 基座（端口 / 注册表 / 契约套件）
基座 ──✗──▶ 外部实现（源码里不出现任何外部包名）
```

## 四、前端如何配合

前端不认识任何具体 provider，只读 `GET /auth/status` 返回的两样东西：
是否需要登录，以及有哪些登录方式（每种是账号密码还是跳转）。

- **入口决策**仍是 `ensureEntry()` 一处：需要登录就去登录页，
  不需要就由 `/auth/auto-login` 裁决。入口实现在 `frontend/src/stores/auth.ts`。
- **登录页**（`frontend/src/components/LoginPage.vue`）按登录方式渲染：
  有账号密码方式才显示表单，每种跳转方式一个按钮。按钮不自动点击，
  免得外部体系报错时反复跳转形成死循环。
- **回调页**（`frontend/src/components/AuthCallback.vue`）核对 state 后换凭据，
  再跳回发起登录前的页面。跳回目标只接受站内相对路径。
- **设置页**按「是否托管密码 / 资料是否可改」裁剪：外部登录方式下，
  安全页不显示密码开关，资料页只读；壁纸是本机外观偏好，仍然可改。

两条容易踩回去的规则：

- **401 的全局跳转**（`frontend/src/utils/globalErrorHandler.ts`）按页面地址判断，
  不按路由的当前地址；并且在登录页、回调页、后端等待页上不跳转。
  整页加载时路由要等目标页组件加载完才完成首次导航，在那之前路由的当前地址
  一直是初始值。此时若因 401 跳转，回调页地址里的一次性授权码就丢了，
  用户会陷入「点登录 → 被送回 → 再点」的循环。
- **已登录进入时也要取登录方式**。入口决策发现有有效令牌就直接放行，
  但刷新后 store 是新的；不补查一次，设置页的开关会停在缺省值（显示成可改）。

## 五、已知限制

| 限制 | 说明 |
|---|---|
| 单用户，数据不隔离 | 登录只回答「能不能进」。按用户隔离数据需要给业务实体加归属，见 [single-account.md](single-account.md) 的「后续多用户如何衍生」 |
| 令牌无法吊销 | 改密码、退出登录都不会让已签发的令牌失效，7 天后自然过期 |
| 桌面版没有 OIDC 回调 | 桌面版前端跑在 `file://`、后端端口动态分配，外部体系跳不回来；需要补自定义协议与深度链接。桌面版请用 `local` |
| 不支持 EdDSA 签名 | 依赖的 jsonwebtoken 9.0.3 不认 Ed25519 密钥；只用 EdDSA 的外部体系会被明确拒绝。主流服务缺省是 RS256 或 ES256 |
| 待处理的跳转请求在内存里 | 后端重启后，重启前发起的登录需要重新发起（10 分钟内有效） |
| 外部资料的镜像不在容器卷里 | 落在设置目录（Docker 容器内缺省 `/app/.config`，不在持久化卷里），容器重建后需要重新登录一次 |

安全方面另有几项既有的问题不在这次范围内，列在这里免得被这次改动掩盖：
`GET /settings` 公开且未脱敏；JWT 密钥在未配置时落到代码里的兜底值；
令牌会出现在 URL 里。

## 六、代码地图

| 作用 | 路径 |
|---|---|
| 端口类型 | `backend-ts/src/modules/auth/providers/auth-provider.port.ts` |
| provider 注册表 | `backend-ts/src/modules/auth/providers/auth-provider-registry.ts` |
| 内置：本地账户 | `backend-ts/src/modules/auth/providers/local-auth.provider.ts` |
| 内置：OIDC | `backend-ts/src/modules/auth/providers/oidc-auth.provider.ts` |
| OIDC 协议客户端 | `backend-ts/src/modules/auth/providers/oidc/oidc-client.ts` |
| OIDC 资料镜像 | `backend-ts/src/modules/auth/oidc-account.store.ts` |
| 请求 → 主体 的裁决点 | `backend-ts/src/modules/auth/authenticator.service.ts` |
| 会话令牌 | `backend-ts/src/modules/auth/session-token.service.ts` |
| 守卫（全局） | `backend-ts/src/modules/auth/auth.guard.ts` |
| 登录入口 | `backend-ts/src/modules/auth/auth.controller.ts` |
| 装配 | `backend-ts/src/modules/auth/auth.module.ts` |

## 七、测试地图

| 覆盖 | 路径 |
|---|---|
| 注册表选择机制 | `backend-ts/test/auth/auth-provider-registry.spec.ts` |
| 守卫 / 裁决点 / 会话令牌 | `backend-ts/test/auth/auth.guard.spec.ts` |
| 容器装配（外部注册的 provider 真的被解析到） | `backend-ts/test/auth/auth.module.wiring.spec.ts` |
| 端口契约 | `backend-ts/test/auth/contracts/` |
| OIDC 协议与必须失败的用例 | `backend-ts/test/auth/oidc/oidc-client.spec.ts` |
| 前端入口决策与跳转登录 | `frontend/src/stores/auth.test.ts` |
| 401 跳转的判断规则 | `frontend/src/utils/globalErrorHandler.test.ts` |
