-- A click search (the dashboard's syntax, e.g. `region:ontario -is:vpn`) a click
-- must match to be sent to the endpoint. NULL sends every click.
ALTER TABLE webhook_endpoints ADD COLUMN filter TEXT;
