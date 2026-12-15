-- Saved and driven spirited drives (Spirited drives V2, phase 2). One row per drive per user: whether it is saved,
-- how often it was driven and the latest rating. `data` is the MyDrive JSON (with a thinned copy of the drive).
-- Last write wins by updated_at.

CREATE TABLE IF NOT EXISTS my_drives (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  data TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, id)
);
