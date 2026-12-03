ALTER TABLE pine_observations
    ADD COLUMN event_close_ms bigint,
    ADD CONSTRAINT pine_event_window_order CHECK (event_close_ms > effective_ms);
