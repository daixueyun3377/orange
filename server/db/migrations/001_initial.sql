CREATE TABLE IF NOT EXISTS jobs (
  id VARCHAR(36) PRIMARY KEY,
  tenant VARCHAR(100) NOT NULL,
  draft MEDIUMTEXT NOT NULL,
  active_version INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS job_versions (
  job_id VARCHAR(36) NOT NULL,
  version INTEGER NOT NULL,
  config MEDIUMTEXT NOT NULL,
  PRIMARY KEY (job_id, version),
  FOREIGN KEY (job_id) REFERENCES jobs(id)
);
CREATE TABLE IF NOT EXISTS interviews (
  id VARCHAR(36) PRIMARY KEY,
  tenant VARCHAR(100) NOT NULL,
  job_id VARCHAR(36) NOT NULL,
  job_version INTEGER NOT NULL,
  candidate VARCHAR(100) NOT NULL,
  candidate_phone VARCHAR(20),
  invite_hash VARCHAR(64) NOT NULL UNIQUE,
  invite_until BIGINT NOT NULL,
  candidate_hash VARCHAR(64) UNIQUE,
  candidate_until BIGINT,
  state MEDIUMTEXT NOT NULL,
  work_pending INTEGER NOT NULL DEFAULT 0,
  video_provider VARCHAR(120) UNIQUE,
  phone_ref VARCHAR(15) UNIQUE,
  revision INTEGER NOT NULL DEFAULT 0,
  created_at BIGINT NOT NULL,
  FOREIGN KEY (job_id, job_version) REFERENCES job_versions(job_id, version)
);
CREATE TABLE IF NOT EXISTS admin_sessions (
  token_hash VARCHAR(64) PRIMARY KEY,
  tenant VARCHAR(100) NOT NULL,
  username VARCHAR(100) NOT NULL,
  expires_at BIGINT NOT NULL
);
