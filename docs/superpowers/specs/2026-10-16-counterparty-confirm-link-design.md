# 对手方确认提醒邮件 + 客户确认链接 — 设计规格

日期：2026-10-16　状态：设计已确认，待用户审阅本文后进入实施计划

## 1. 目标

新的对手方条目产生、且没有 `client_notify_email` 时，给该条目关联的**本公司客户**的 `notify_email` 发提醒邮件，
邮件里带一个**仅限该条记录**的确认链接。本公司客户人员在链接页补全身份信息和对方通知邮箱，
提交后条目自动变为「已确认」。

## 2. 已确认的决定

| 项 | 决定 |
|---|---|
| 触发范围 | ① Fireblocks 白名单 `*_wallet.asset.added` 新建的条目；② 自动入金新发现的待确认条目（仅真正新建时） |
| 白名单条目初始状态 | 仍为 `active`（不改变现有匹配），邮件只是让客户补邮箱并核对身份 |
| 入金新发现条目 | 保持 `pending`，客户提交后才 `active`；创建时把收款的本公司客户写入 `company_client_id` 作为收件人 |
| 提交校验 | 邮箱 + 身份信息必填（个人：名/姓；公司：公司全称），通过后自动 `status='active'`；不完整不允许提交 |
| 无收件人时 | 没有关联客户或客户没配 `notify_email`：只发给 `completionNotifyEmail`，邮件顶部 ACTION NEEDED 提示；有客户时也另抄送一份给 `completionNotifyEmail` |
| 定时全量同步 | 不发邮件（避免首次同步邮件爆炸） |
| 去重 | 每个条目只发一次；同一白名单钱包多个资产会各发一封（后续可再做合并） |

## 3. 数据

迁移 `043_counterparty_confirm_requests.sql`：

```
counterparty_confirm_requests
  id            SERIAL PK
  entry_id      INTEGER NOT NULL REFERENCES travel_rule_counterparty_directory(id) ON DELETE CASCADE
  token_hash    CHAR(64) NOT NULL UNIQUE      -- SHA-256(token)，库里不存明文
  expires_at    TIMESTAMPTZ NOT NULL           -- 默认创建后 7 天，CONFIRM_LINK_TTL_DAYS 可配
  sent_to       TEXT                           -- 实际收件人（逗号分隔）
  email_error   TEXT
  submitted_at  TIMESTAMPTZ
  submitted_ip  VARCHAR(64)
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
  UNIQUE (entry_id)                            -- 每个条目一个请求 = 去重
```

## 4. 组件

- `src/services/counterparty-confirm-service.js`：创建请求（生成 token、落库、发邮件）、按 token 取条目安全视图、提交校验与落库。
- `src/routes/counterparty-confirm-routes.js`：`GET/POST /api/public/counterparty-confirm`，免登录；按 token 只读写**该条记录**；按 IP 限流。
- `public/counterparty-confirm.html` + `public/js/counterparty-confirm.js`：英文、宽度自适应的客户确认页。
- 邮件：`sendCounterpartyConfirmEmail`（`modules/src/notification/notification.service.js` + `notification-service.js` 代理）。
- 触发点：`fireblocks-whitelist-address-service.js` 的 `handleWalletAssetAddedWebhook` 末尾；`fireblocks-transaction-service.js` 入金 Step 0b（`recordPendingInboundSender` 改为返回是否新建）。
- `auth-middleware.js` 的 `EXEMPT_PATHS` 增加 `/counterparty-confirm.html`、`/api/public/counterparty-confirm`。

## 5. 链接与安全

- Token：32 字节随机数（base64url），库里仅存 SHA-256；链接 `${APP_BASE_URL}/counterparty-confirm.html?token=…`。
- 接口只返回该条目的安全字段（钱包地址、币种、链、白名单名称、当前身份与邮箱、状态），不返回其它条目、不暴露内部字段（applicant_id、client_id、wallet_id 等）。
- 可写字段白名单：类型、名/姓（及英文名）、公司全称（及英文名）、`client_notify_email`。钱包地址、币种、链只读。
- 无效 / 过期 / 已提交的 token：统一通用响应，不泄露是否存在；按 IP 限流。
- 提交成功后链接作废；提交按「人工编辑」处理（`manually_edited`），不被白名单同步覆盖；记录提交时间和 IP。
- 前提：`APP_BASE_URL` 必须是客户可访问的公网地址（现默认 `http://localhost:3000`）。

## 6. 邮件

英文，沿用现有邮件样式。内容：来源说明（新白名单 / 入金新发现）、钱包地址与钱包名、币种与链、已解析出的身份（如有）、确认按钮。称呼用本公司客户的公司名。
抄送运营的那份顶部带收件情况提示（已发给谁 / 无客户邮箱需人工转发）。

## 7. 测试

- 单元测试：token 生成与哈希、过期判断、提交校验、收件人决策（纯函数）。
- 本地数据库实测：创建请求、重复触发去重、过期、重复提交、越权读取。
- jsdom 冒烟测试确认页。

## 8. 待补充（用户后续提供）

对外链接的其它描述 / 要求（用户 2026-10-16 说明稍后补充）。**在收到这部分之前，第 5 节的安全设计与链接形态不视为最终。**

## 9. 非目标

- 不做定时全量同步触发、不做同钱包多资产合并成一封、不做重发 / 撤销链接的管理界面。
