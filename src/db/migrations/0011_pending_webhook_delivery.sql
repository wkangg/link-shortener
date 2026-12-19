-- The rowid (event id) breaks ties for ORDER BY due_at, id within an endpoint.
CREATE INDEX webhook_pending_endpoint_due ON webhook_events (endpoint_id, due_at) WHERE status = 'pending';
