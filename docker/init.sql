-- 用户表
CREATE TABLE users (
  id SERIAL PRIMARY KEY,
  user_id VARCHAR(255) UNIQUE NOT NULL,
  email VARCHAR(255),
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- 审核结果表
CREATE TABLE verification_results (
  id SERIAL PRIMARY KEY,
  user_id VARCHAR(255) NOT NULL REFERENCES users(user_id),
  status VARCHAR(50),
  review_result TEXT,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX idx_user_id ON users(user_id);
CREATE INDEX idx_verification_user_id ON verification_results(user_id);

-- Travel Rule Applicant 登记表
-- 仅在收到 Sumsub Webhook 确认「创建完成」且「审核通过（GREEN）」后才写入
-- （由 src/services/applicant-persistence-service.js 维护）
CREATE TABLE IF NOT EXISTS travel_rule_applicants (
  id                  SERIAL PRIMARY KEY,
  sumsub_applicant_id VARCHAR(64) UNIQUE NOT NULL,
  external_user_id    VARCHAR(255) NOT NULL,
  applicant_type      VARCHAR(20) NOT NULL,      -- 'individual' | 'company'
  level_name          VARCHAR(255),
  env                 VARCHAR(20) NOT NULL,      -- 'sandbox' | 'production'
  info                JSONB,                     -- firstName/lastName/companyName/country 等
  review_status       VARCHAR(20) NOT NULL DEFAULT 'approved',
  approved_at         TIMESTAMP NOT NULL,
  created_at          TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_tr_applicants_type_env ON travel_rule_applicants(applicant_type, env);
