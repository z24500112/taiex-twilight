-- K線標籤 of a 快速選股 template (user, 2026-12-31): 進場 on each day the
-- template selects the stock. It follows the template as it is now; once that
-- is deleted the tag asks for another.
ALTER TABLE chart_tags
    ADD COLUMN kind text NOT NULL DEFAULT 'script' CHECK (kind IN ('script','screener')),
    ADD COLUMN screener_id bigint REFERENCES screeners(id) ON DELETE SET NULL,
    ALTER COLUMN source DROP NOT NULL,
    ADD CONSTRAINT chart_tags_have_a_script CHECK (kind <> 'script' OR source IS NOT NULL);
CREATE INDEX chart_tags_by_screener ON chart_tags(screener_id) WHERE screener_id IS NOT NULL;
