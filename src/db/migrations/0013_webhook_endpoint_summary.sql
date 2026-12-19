-- Cover dashboard counts and the latest finished event for each endpoint.
CREATE INDEX webhook_events_endpoint_finished
    ON webhook_events (endpoint_id, finished_at, id, status)
    WHERE finished_at IS NOT NULL;
