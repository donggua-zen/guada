---
status: current
verified: 2026-12-05
verified-at: 20de3d60
covers: backend-ts/src/modules/users/, backend-ts/src/common/utils/password-strength.util.ts, backend-ts/src/modules/auth/account-file.store.ts, backend-ts/src/modules/auth/providers/local-auth.provider.ts
---

# 单账户模型（account.json）

> 本篇讲内置的本地账户（登录方式 `local`）。登录方式如何替换、如何对接外部账号体系，
> 见 [auth-provider-architecture.md](auth-provider-architecture.md)。

## 定位：这不是安全边界

应用数据（会话、角色、知识库、机器人）在磁盘上明文存储，**账户密码不构成安全边界**。
它的唯一用途是：**公网部署时挡住路人**，不让任何能访问到地址的人直接进入。

因此本模型刻意不做这些事：

| 不做 | 原因 |
|---|---|
| ~~密码复杂度策略~~ → **基础强度已做**（见下） | 早期判断是"数据都裸奔了，装锁没意义"；引入移动访问/公网隧道后，密码成为**唯一**外部门禁，故补了基础策略 |
| 登录失败限流 / 锁定 | 同上；暴力破解者拿到的也只是明文本来就在磁盘上的数据 |
| Token 吊销 / 会话管理 | 无多用户，会话只证明"你知道密码"；登出只清浏览器 Cookie，不吊销已签发令牌 |
| 密码找回流程 | 见下「遗忘密码」 |
| 二次验证 / 硬件密钥 | 超出"挡路人"的定位 |

> **密码强度（2026-10 起）**：`user.service.ts` 的 `setPassword` 调用
> `validatePasswordStrength()`。基础要求 ≥ 8 位且「字母/数字/符号」至少 2 类，常见弱密码与含
> 用户名的密码一律拒绝；**公网访问开启期间**（`isPublicAccessEnabled()`）要求 ≥ 12 位、三类齐全。
> 强度只在设置/修改密码时用明文校验一次，不在启动期或开启入口时对存量密码二次判断。
> 详见 [mobile-access.md](../mobile-access.md#密码强度策略)。

## 账户存储

**`<SETTINGS_DIR>/account.json`**（与 `models.json` 同目录；Electron 下即 `~/.guada/account.json`）：

```json
{
  "username": "guada",
  "passwordHash": null,
  "nickname": "管理员",
  "avatarUrl": "uploads/avatars/xxx.jpg",
  "wallpaperUrl": null,
  "createdAt": "2026-09-12T06:52:45.516Z",
  "updatedAt": "2026-09-12T06:52:45.516Z"
}
```

- `passwordHash` 为 `null` / 缺失 → **未设密码**（免登录）
- `passwordHash` 有值 → 必须登录（bcrypt，与历史账户同格式）
- 无 `id` 字段：单账户不需要主键。会话令牌的载荷是固定的本地主体 id，不依赖可变的用户名
- 头像/壁纸仍走既有 `uploads/` 上传管线，只把引用路径写回本文件

内存缓存 + 原子写（tmp + rename + Windows EPERM 退避重试）。

## 密码即免登录开关

**密码存在与否，就是免登录开关**——不再有独立的 `autoLoginEnabled` 设置。
（两者语义重叠：留着会出现"设了密码却仍免登录"的坑，等于密码形同虚设。）

**UI 入口**：设置中心 → 安全设置 → 「访问密码」开关（开启即设置密码，关闭即清除密码）；已设密码时同页显示修改密码表单，免密状态下不显示。

| 端点 | 可见性 | 行为 |
|---|---|---|
| `GET /auth/status` | 公开 | `{ passwordSet, authRequired, provider }` —— 前端据此决定直接进入、走登录页，还是跳转外部登录 |
| `POST /auth/login` | 公开 | 校验 username + password（均大小写不敏感）；**未设密码时用户名匹配即放行**（免密实例不该有"任何密码都失败"的死路） |
| `POST /auth/auto-login` | 公开 | **仅在未设密码时**签发凭据；已设密码返回 400 |
| `POST /auth/authorize` / `POST /auth/callback` | 公开 | 跳转式登录的发起与回调，本地账户用不到，见 [auth-provider-architecture.md](auth-provider-architecture.md) |
| `PUT /user/password` | 需鉴权 | 设置/修改密码（已设密码时需旧密码） |
| `POST /user/password/change` | 需鉴权 | 同上（前端用） |
| `DELETE /user/password` | 需鉴权 | 清除密码 → 回到免登录 |

**前端入口约定**：路由守卫统一走 `authStore.ensureEntry()`——浏览器凭据只存在 HttpOnly 会话 Cookie（页面脚本不可读），因此入口决策由服务端确认：查 `/auth/status`，需要登录时用受保护接口探测 Cookie 是否仍有效；未设密码（或状态未知）时由 `/auth/auto-login` 裁决（服务端权威，不会绕过密码）。`/login` 另设**反向守卫**：免密则自动进入并重定向，确保免密实例既不显示、也无法停留在登录页（兜住 401 全局跳转与"退出登录"落入 `/login` 的情况）。`/auth/status` 查询失败**不得**被当作"已设密码"。

**鉴权守卫**（`AuthGuard`）：以 `APP_GUARD` 全局注册，控制器默认受保护，`@Public()`
是唯一的公开白名单。请求带会话 Cookie → 校验并放行；无凭据 → 未设密码则放行，否则 401。
HTTP 守卫、两个 WebSocket 网关的手写校验统一经 `AuthenticatorService` 与凭据验证器链解析，
不再各自判断；URL 里不再携带任何令牌。

> ⚠️ 实现注意：判断「是否设了密码」之前**必须**先等账户加载完成
> （`LocalAuthProvider.isAuthRequired` 内的 `ensureReady`）。
> 预热前读到空账户会把"已设密码"误判为免登录而放行——这是安全语义问题，不是性能问题。

## 保留的边界

单账户移除的是**归属校验**（"这条数据是不是你的"），**不是鉴权**：

- 保留：`AuthGuard` 对全部业务路由的访问控制（未设密码时免登录，设了密码则必须带有效会话 Cookie）
- 移除：`session.userId !== userId` 这类比较（单账户下恒真，是死逻辑）
- 公开路由只有显式标了 `@Public()` 的那些：登录入口（含 `/auth/status`）、健康检查、能力查询等

## 遗忘密码怎么办

编辑 `account.json`，删掉 `passwordHash` 那一行（或置为 `null`），重启即可重新无密码进入。
这是刻意保留的逃生通道——既然不做安全边界，就不该有把用户锁在门外自己的数据之外的设计。

> 历史包袱说明：早期版本用 `password_is_set.txt`（安装目录下的标记文件）记录"是否已设密码"，
> 该文件在升级时会被覆盖丢失、Electron 下还可能只读，已删除——状态改由账户文件本身承担。

## 从多账户升级（历史）

多账户到单账户的迁移早已完成，当前版本**不包含**任何启动期引导逻辑：

- `account.json` 不存在时，`AccountFileStore` 在第一次访问时写入默认账户，见其 `ensureReady`
- 旧 Prisma 主库不再被读取。仅当「旧库存在而 `_meta.db` 不存在」时，启动会告警并提示
  先装 v1.0.8 启动一次完成迁移（`main.ts` 的 `warnIfLegacyDatabaseUnmigrated`）

### DB 中的 user 表

`user` / `user_setting` 表只存在于旧的 `ai_chat.db` 里，当前代码没有任何读写路径。
迁移 `0005_drop_user_dimension` 只移除真正阻塞写入的 `userId` 列：
`mcp_server.user_id`（NOT NULL + FK）与 `file.upload_user_id`（只写不读）。

## 数据不再按用户隔离

`userId` 作为数据归属维度已**彻底移除**：

- 文件格式（`sessions/<id>/meta.json`、`_groups.json`、`agents/<id>/AGENT.md`、
  `bots/<id>.yaml`、`kb.json`、`scheduler/tasks.json`）不再写 userId；
  旧文件里的残留字段读取时忽略（向后兼容，无需数据迁移）
- 仓储签名（`findByUserId` → `findAll`、`listWebSessionIds()` 等）与 SSE 订阅分区同步去维度
- 冻结表（session/character/kb/bot/…）保留 userId 列，仅作回滚快照

## 后续多用户如何衍生

本基础版是单账户的**收敛实现**，多用户应在它之上衍生而非把 userId 重新耦合回来：

- 账户层：登录方式已经收敛为可替换的 `AuthProviderPort`（见 [auth-provider-architecture.md](auth-provider-architecture.md)），
  请求到主体的解析是 `AuthenticatorService` 单点，主体已带稳定 id——这两处是扩展点。
- 归属层：`userId` 需要重新引入时，建议**只在业务实体上加字段**，
  并把这层做成独立中间件/守卫，而不是散落在每个仓储方法签名里（这正是本次移除的形态）。
- 会话/角色/KB/机器人已是文件存储，加 `ownerId` 字段即可按用户分区，无需动存储层。
