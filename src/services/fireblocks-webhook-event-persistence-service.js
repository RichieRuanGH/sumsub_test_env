'use strict';
/**
 * Fireblocks webhook 事件去重认领表（fireblocks_webhook_events）的持久化层。
 * 供 fireblocks-routes.js 的真实 /webhook 路由在派发到各事件分支前调用 claim()，原子认领
 * 一次事件，同时防住「顺序重发」和「并发重复投递」两种重复处理——详见建表 SQL
 * （docker/init_fireblocks_webhook_events.sql）头部注释。
 *
 * 与本项目其余 *-persistence-service.js 相同的 fail-open 约定：数据库不可用/查询失败时
 * claim() 直接放行（claimed:true），不阻断 webhook 主流程——这意味着 DB 不可用时去重保护本身
 * 会失效，但这是本项目一贯的取舍（DB 是常驻核心服务，非可选组件；不可用时优先保证功能可用，
 * 而不是为了保护而卡住主流程）。
 *
 * Persistence layer for the Fireblocks webhook event dedup-claim table
 * (fireblocks_webhook_events). Called by fireblocks-routes.js's real /webhook route — claim() runs
 * before dispatching to any event branch, atomically claiming the event once, guarding against both
 * "sequential redelivery" and "concurrent duplicate delivery" — see the header comment on the table's
 * DDL (docker/init_fireblocks_webhook_events.sql) for details.
 *
 * Follows the same fail-open convention as every other *-persistence-service.js in this project:
 * when the database is unavailable/a query fails, claim() lets the event through (claimed:true)
 * rather than blocking the webhook flow — meaning the dedup protection itself becomes unavailable
 * when the DB is down, a deliberate tradeoff consistent with the rest of this project (the DB is a
 * permanent core service, not optional; when it's unavailable, keeping functionality working takes
 * priority over blocking the main flow for protection's sake).
 */
const dbClient = require('./db-client');

/**
 * 原子认领一个事件。claimed:true 表示本次调用成功认领（应继续处理，处理完调 markDone/markError）；
 * claimed:false 表示已被之前的调用认领过（应跳过，不再处理）。
 * Atomically claims an event. claimed:true means this call successfully claimed it (processing
 * should proceed, followed by markDone/markError); claimed:false means it was already claimed by an
 * earlier call (processing should be skipped).
 */
async function claim(eventKey, eventType, fbTxnId) {
  if (!dbClient.isConfigured() || !eventKey) return { claimed: true };
  try {
    const result = await dbClient.query(
      `INSERT INTO fireblocks_webhook_events (event_key, event_type, fb_txn_id)
       VALUES ($1,$2,$3)
       ON CONFLICT (event_key) DO NOTHING
       RETURNING event_key`,
      [eventKey, eventType, fbTxnId || null]
    );
    return { claimed: result.rows.length > 0 };
  } catch (e) {
    console.warn(`[FB Webhook Event] 认领失败，放行处理 (eventKey=${eventKey}):`, e.message);
    return { claimed: true };
  }
}

/** 处理成功后标记为 done */
/** Marks the event done after successful processing */
async function markDone(eventKey) {
  if (!dbClient.isConfigured() || !eventKey) return;
  try {
    await dbClient.query(
      `UPDATE fireblocks_webhook_events SET status = 'done', updated_at = NOW() WHERE event_key = $1`,
      [eventKey]
    );
  } catch (e) {
    console.warn(`[FB Webhook Event] 标记 done 失败 (eventKey=${eventKey}):`, e.message);
  }
}

/**
 * 处理失败时标记为 error（保留该行，不删除、不自动重试）——此时已经给 Fireblocks 回过 200，
 * 它不会因为这里失败而重发；留一条可查询的记录供人工排查，需要重跑就用已有的
 * /test/outbound、/test/inbound 手动模拟端点，与 tr-hash-sync-persistence-service.js 的
 * markFailed() 是同一套约定。
 * Marks the event error on a processing failure (keeps the row, doesn't delete it or auto-retry) —
 * by this point 200 has already been returned to Fireblocks, so it won't redeliver because of a
 * failure here; a queryable record remains for manual troubleshooting, and a manual rerun uses the
 * existing /test/outbound, /test/inbound mock endpoints — the same convention as
 * tr-hash-sync-persistence-service.js's markFailed().
 */
async function markError(eventKey, errorMessage) {
  if (!dbClient.isConfigured() || !eventKey) return;
  try {
    await dbClient.query(
      `UPDATE fireblocks_webhook_events SET status = 'error', error_message = $2, updated_at = NOW() WHERE event_key = $1`,
      [eventKey, errorMessage || null]
    );
  } catch (e) {
    console.warn(`[FB Webhook Event] 标记 error 失败 (eventKey=${eventKey}):`, e.message);
  }
}

module.exports = { claim, markDone, markError };
