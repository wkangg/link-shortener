-- Reserve each lookup before sending it, including attempts that never return a result.
CREATE TABLE ip_reputation_usage (
    day      INTEGER PRIMARY KEY, -- UTC days since the Unix epoch
    attempts INTEGER NOT NULL CHECK (attempts > 0)
) STRICT;

-- Before this migration only successful lookups were recorded.
INSERT INTO ip_reputation_usage (day, attempts)
SELECT checked_at / 86400000, COUNT(*) FROM ip_reputation GROUP BY checked_at / 86400000;
