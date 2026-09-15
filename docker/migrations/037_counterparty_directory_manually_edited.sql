-- 交易对手地址簿加 manually_edited 标记 + 白名单条目 fullName 改为从钱包名解析。
--
-- 1. manually_edited：运营通过"📋 已录入的对手方"编辑表单（PATCH /api/counterparties/:id）实际改动了
--    label/counterparty_type/counterparty_info/crypto_chain/fireblocks_workspace_id 任一字段时置为
--    TRUE。Fireblocks 白名单同步（upsertFromWhitelist）遇到已置位的行整行跳过、不再覆盖——此前每次
--    同步都会用钱包名重写 label/counterparty_info，把人工改好的公司法定名称冲掉。
--    仅关联本公司客户（company_client_id，含白名单 asset.added 自动关联）不算人工修改。
-- 2. 回填：历史上被人工改过的白名单行，counterparty_info 不再是同步生成的 {"fullName": label}，
--    或类型被改成了 individual——据此标记为 manually_edited。
-- 3. 未被人工改过的白名单行，类型 + 身份信息按钱包名重算（与 counterparty-directory-service.js 的
--    parseWhitelistWalletName() 保持一致）：
--    - "XXXXXX-IND/COM-名称"（分隔符 "-" 或 "_"，IND/COM 不区分大小写）：COM → company +
--      fullName=名称；IND → individual，名称按第一个 "_" 拆成 firstName/lastName（无 "_" 时只有 firstName）；
--    - 其它格式：company + 第一个 "-" 或 "_" 之后的部分（去首尾空格），无分隔符或截取为空时保留完整钱包名；
--    label 为 wallet_id 兜底值（钱包无名称）的行不动。
--
-- Adds a manually_edited flag to the counterparty directory + derives whitelist entries' fullName
-- from the wallet name.
--
-- 1. manually_edited: set TRUE when staff actually change any of label/counterparty_type/
--    counterparty_info/crypto_chain/fireblocks_workspace_id via the "Entered Counterparties" edit
--    form (PATCH /api/counterparties/:id). The Fireblocks whitelist sync (upsertFromWhitelist) skips
--    flagged rows entirely instead of overwriting them — previously every sync rewrote
--    label/counterparty_info from the wallet name, wiping out a manually corrected legal name.
--    Linking a company client alone (company_client_id, including the whitelist asset.added
--    auto-link) does not count as a manual edit.
-- 2. Backfill: whitelist rows edited by hand in the past no longer hold the sync-generated
--    {"fullName": label}, or were switched to individual — flag those as manually_edited.
-- 3. Whitelist rows not edited by hand get type + identity recomputed from the wallet name (kept in
--    line with parseWhitelistWalletName() in counterparty-directory-service.js):
--    - "XXXXXX-IND/COM-Name" (separator "-" or "_", IND/COM case-insensitive): COM -> company +
--      fullName=Name; IND -> individual, Name split at its first "_" into firstName/lastName (only
--      firstName when there's no "_");
--    - any other format: company + the part after the first "-" or "_" (trimmed), keeping the whole
--      wallet name when there's no separator or the remainder is empty;
--    rows whose label is the wallet_id fallback (unnamed wallet) are left alone.
-- 整个文件放在一个事务里：db-migrate.sh 逐条自动提交，中途失败时若 ALTER 已提交而文件未记录，
-- 重跑会再执行一次第 2 步回填，把第 3 步已重算的行误标为人工修改。
-- The whole file runs in one transaction: db-migrate.sh otherwise autocommits statement by
-- statement, so a mid-file failure would leave the ALTER committed but the file unrecorded, and a
-- rerun would redo step 2's backfill and mis-flag rows step 3 had already recomputed.
BEGIN;

ALTER TABLE travel_rule_counterparty_directory
  ADD COLUMN IF NOT EXISTS manually_edited BOOLEAN NOT NULL DEFAULT FALSE;

UPDATE travel_rule_counterparty_directory
   SET manually_edited = TRUE
 WHERE source = 'whitelist'
   AND manually_edited = FALSE
   AND (counterparty_type <> 'company'
        OR counterparty_info::jsonb <> jsonb_build_object('fullName', COALESCE(label, wallet_address)));

UPDATE travel_rule_counterparty_directory d
   SET counterparty_type = p.counterparty_type,
       counterparty_info = p.counterparty_info
  FROM (
    SELECT id,
           CASE WHEN kind = 'IND' THEN 'individual' ELSE 'company' END AS counterparty_type,
           CASE
             WHEN kind = 'COM' THEN jsonb_build_object('fullName', rest)
             WHEN kind = 'IND' THEN jsonb_strip_nulls(jsonb_build_object(
               'firstName', NULLIF(btrim(split_part(rest, '_', 1)), ''),
               'lastName',  CASE WHEN position('_' in rest) > 0
                                 THEN NULLIF(btrim(substring(rest from position('_' in rest) + 1)), '')
                            END))
             ELSE jsonb_build_object('fullName',
               COALESCE(NULLIF(btrim(substring(name from '[-_](.*)$')), ''), name))
           END AS counterparty_info
      FROM (
        SELECT id, name,
               CASE WHEN btrim(m[2]) <> '' THEN upper(m[1]) END AS kind,
               btrim(m[2]) AS rest
          FROM (
            SELECT id, btrim(label) AS name,
                   regexp_match(btrim(label), '^[^-_]*[-_]\s*(IND|COM)\s*[-_](.*)$', 'i') AS m
              FROM travel_rule_counterparty_directory
             WHERE source = 'whitelist'
               AND manually_edited = FALSE
               AND label IS NOT NULL
               AND label IS DISTINCT FROM wallet_id
          ) raw
      ) parsed
  ) p
 WHERE d.id = p.id;

COMMIT;
