-- Encryption at rest for synced account data (server/lib/userDataCrypto.ts).
-- plain_bytes: the drive's JSON size before encryption, so the account's storage cap keeps counting real data
-- (ciphertext is compressed). NULL on rows written before this migration: those count their stored length.
ALTER TABLE my_drives ADD COLUMN plain_bytes INTEGER;

-- Rows still stored as plaintext, for the background sweep that encrypts them. Partial indexes: empty once every row
-- is encrypted, so a cold Worker's check reads nothing. The sweep's queries must repeat this WHERE text exactly.
CREATE INDEX IF NOT EXISTS settings_plaintext ON settings (user_id, kind) WHERE substr(data, 1, 5) != 'enc1.';
CREATE INDEX IF NOT EXISTS my_drives_plaintext ON my_drives (user_id, id) WHERE substr(data, 1, 5) != 'enc1.';
