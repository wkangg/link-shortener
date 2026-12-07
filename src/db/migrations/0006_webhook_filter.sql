-- A click search (the dashboard's syntax, e.g. `region:ontario -is:bot`) a click
-- must match to be sent to the endpoint. NULL sends every click. It replaces
-- `skip`: each skipped category becomes an `-is:` term.
ALTER TABLE webhook_endpoints ADD COLUMN filter TEXT;

UPDATE webhook_endpoints
SET filter = (SELECT group_concat('-is:' || value, ' ') FROM json_each(skip));

ALTER TABLE webhook_endpoints DROP COLUMN skip;
