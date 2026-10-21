-- 地址簿条目加 conflict_entry_id：同一 workspace 里，新的白名单钱包与已有记录（同地址 + 同资产）身份不一致时，
-- 新条目先建成「待确认」，并用本列指向被冲突的旧条目；本公司客户在确认页选择「用最新信息覆盖」或
-- 「保留现有信息」后，新条目转为 status='superseded'（不参与任何匹配、也不出现在列表默认视图，
-- 留作墓碑，避免 Fireblocks 重复投递同一事件时又把它建回来）。旧条目被删除时本列置空。
-- status 新增取值 'superseded'（列为 VARCHAR(20)，无需改结构）。
--
-- Adds conflict_entry_id to directory entries: within one workspace, when a new whitelisted wallet's
-- identity disagrees with an existing record (same address + same asset), the new entry is first created
-- as Pending and this column points at the conflicting old entry; after the company client chooses "use
-- the latest information (overwrite)" or "keep the existing information" on the confirm page, the new entry
-- becomes status='superseded' (excluded from all matching and from the default list view, kept as a
-- tombstone so a redelivered Fireblocks event does not recreate it). Set to NULL if the old entry is
-- deleted. status gains the value 'superseded' (the column is VARCHAR(20), no structural change needed).
ALTER TABLE travel_rule_counterparty_directory
  ADD COLUMN IF NOT EXISTS conflict_entry_id INTEGER
    REFERENCES travel_rule_counterparty_directory(id) ON DELETE SET NULL;
