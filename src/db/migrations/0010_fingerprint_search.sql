-- Exact fp:= searches ignore case. Keep clicks_fingerprint for case-sensitive
-- dimension filters and use the timestamp here for newest-first history.
CREATE INDEX clicks_fingerprint_search ON clicks (fingerprint COLLATE NOCASE, ts) WHERE fingerprint IS NOT NULL;
