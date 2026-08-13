-- Fireblocks webhook 事件去重认领表（fireblocks_webhook_events）。
-- POST /api/fireblocks/webhook 在派发到各事件分支（isCreate/isCompleted/isVaultAssetAdded/
-- isWalletAssetAdded）处理之前，先原子 INSERT ... ON CONFLICT DO NOTHING 认领一次——防住两类
-- 重复处理：① Fireblocks 因超时/运营手动 resend 而顺序重发同一个历史事件；② 两份相同事件几乎
-- 同时到达（并发重复投递），"先查状态再处理"的写法防不住后者，原子 INSERT 可以。
-- event_key 按事件语义（不是原始 payload 字符串）+ 资源 ID 拼接，新旧两种 payload 格式
-- （transaction.created / TRANSACTION_CREATED）会折叠成同一个 key。
-- 只对真实 webhook 路由生效，不影响 /test/outbound、/test/inbound 两个手动模拟测试端点。
-- 独立 SQL 文件，随 docker-compose.yml 新增的 volume 挂载条目一并加载到
-- /docker-entrypoint-initdb.d/，不与主 init.sql 混合。用 CREATE TABLE IF NOT EXISTS，
-- 可安全对已初始化过的数据库重复执行。
--
-- Fireblocks webhook event dedup-claim table (fireblocks_webhook_events).
-- Before POST /api/fireblocks/webhook dispatches to any event branch (isCreate/isCompleted/
-- isVaultAssetAdded/isWalletAssetAdded), it first atomically claims the event via
-- INSERT ... ON CONFLICT DO NOTHING — guarding against two kinds of duplicate processing:
-- (1) Fireblocks sequentially redelivering the same historical event on timeout or a manual
-- operator resend; (2) two copies of the same event arriving nearly simultaneously (concurrent
-- duplicate delivery), which a "check state then process" approach cannot prevent but an atomic
-- INSERT can. event_key is built from the event's semantic category (not the raw payload string)
-- plus the resource id, so the two payload formats (transaction.created / TRANSACTION_CREATED)
-- collapse into the same key. Only applies to the real webhook route — never the /test/outbound,
-- /test/inbound mock endpoints. A standalone SQL file, loaded into /docker-entrypoint-initdb.d/ via
-- the extra volume mount added to docker-compose.yml, not mixed into the main init.sql. Uses
-- CREATE TABLE IF NOT EXISTS, safe to re-run against an already-initialized database.

CREATE TABLE IF NOT EXISTS fireblocks_webhook_events (
  event_key     VARCHAR(255) PRIMARY KEY,  -- '<category>:<resourceId|data.id>' 或 '<category>:<id1>:<id2>'，见路由层 eventKey 拼接规则
  event_type    VARCHAR(20)  NOT NULL,     -- 'create' | 'completed' | 'vault_asset' | 'wallet_asset'
  fb_txn_id     VARCHAR(255),              -- Fireblocks 交易 ID（仅 create/completed 分支有值，供排查用）
  status        VARCHAR(20)  NOT NULL DEFAULT 'processing', -- 'processing' | 'done' | 'error'
  error_message TEXT,                      -- status='error' 时的错误详情，不自动重试，供人工排查
  created_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_fb_webhook_events_status ON fireblocks_webhook_events(status) WHERE status = 'error';
