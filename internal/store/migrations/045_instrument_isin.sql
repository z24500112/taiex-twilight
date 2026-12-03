ALTER TABLE instruments ADD COLUMN isin text CHECK (isin IS NULL OR isin ~ '^[A-Z]{2}[A-Z0-9]{9}[0-9]$');
