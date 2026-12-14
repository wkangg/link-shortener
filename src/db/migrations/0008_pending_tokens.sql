-- Expiry runs whenever a batch includes browser reports. Keep only outstanding
-- tokens in time order so the sweep skips the rest of the click history.
CREATE INDEX clicks_pending_ts ON clicks (ts) WHERE token IS NOT NULL;
