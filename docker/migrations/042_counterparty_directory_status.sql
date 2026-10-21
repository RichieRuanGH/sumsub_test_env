-- 对手方地址簿加 status：'active'（已确认，默认，参与所有匹配/下拉）| 'pending'（待确认，不参与任何
-- 扫描匹配，也不出现在默认列表/下拉框里）。自动入金收到未登记在地址簿的发送方地址时，系统自动建一条
-- source='inbound_auto'、status='pending' 的条目，之后由运营在「已录入对手方」页确认/补全。
-- 已有数据全部落在默认值 'active'，行为不变。
--
-- Adds status to the counterparty directory: 'active' (confirmed — the default, takes part in all
-- matching and dropdowns) | 'pending' (awaiting confirmation — takes no part in any scan/match and is
-- absent from the default list/dropdowns). When automated inbound receives a sender address not in
-- the directory, the system creates a source='inbound_auto', status='pending' entry, which staff then
-- confirm/complete on the "Entered Counterparties" page. All existing rows land on the default
-- 'active', so behavior is unchanged.
ALTER TABLE travel_rule_counterparty_directory
  ADD COLUMN IF NOT EXISTS status VARCHAR(20) NOT NULL DEFAULT 'active';
CREATE INDEX IF NOT EXISTS idx_tr_cp_directory_status ON travel_rule_counterparty_directory(status);
