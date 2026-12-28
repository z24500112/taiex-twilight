-- AI 連線: a piece of software that asks for a secret when it registers
-- (Google's account linking sends one with every request) gets it. Kept only
-- by its hash, as the tokens are.
ALTER TABLE ai_clients ADD COLUMN secret_hash text;
