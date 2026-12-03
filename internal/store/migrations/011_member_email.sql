-- Existing accounts retain their credentials and may have no contact address.
-- Email is unverified contact information, not a login or recovery credential.
ALTER TABLE users ADD COLUMN email text CHECK (email IS NULL OR (length(email) BETWEEN 3 AND 254 AND email = btrim(email)));
