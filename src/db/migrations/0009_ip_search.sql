-- Exact IP searches ignore case and show newest clicks first. Keep the binary
-- clicks_ip index for classification and reputation updates.
CREATE INDEX clicks_ip_search ON clicks (ip COLLATE NOCASE, ts) WHERE ip IS NOT NULL;
