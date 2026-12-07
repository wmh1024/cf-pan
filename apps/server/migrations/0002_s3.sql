-- S3-compatible API: per-user access keys and in-progress multipart uploads.
CREATE TABLE s3_keys (
  access_key TEXT PRIMARY KEY,
  -- SigV4 needs the plain secret on the server side (it is an HMAC key, not a password).
  secret TEXT NOT NULL,
  user_id INTEGER NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  last_used_at INTEGER
);
CREATE INDEX s3_keys_user ON s3_keys(user_id);

CREATE TABLE s3_uploads (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  bucket TEXT NOT NULL,
  key TEXT NOT NULL,
  -- Absolute real path of the target file.
  path TEXT NOT NULL,
  -- 'native': parts go straight to the driver's multipart API; 'staged': parts are kept in R2 and joined on complete.
  mode TEXT NOT NULL,
  native_id TEXT,
  mime TEXT,
  created_at INTEGER NOT NULL
);
