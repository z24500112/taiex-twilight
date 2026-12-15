-- A member's backtest stays their own until they share it: shared_at is
-- when they switched sharing on, and every active member then reads the
-- whole result, copies its version into their own strategies and comments
-- on it.
ALTER TABLE backtests ADD COLUMN shared_at timestamptz;
CREATE INDEX backtests_shared ON backtests(shared_at DESC, id DESC) WHERE shared_at IS NOT NULL;

-- The discussion of a shared backtest. A comment is plain text; its author
-- or the backtest's owner deletes it.
CREATE TABLE backtest_comments (
 id bigserial PRIMARY KEY,
 backtest_id bigint NOT NULL REFERENCES backtests(id) ON DELETE CASCADE,
 user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 2000),
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX backtest_comments_backtest ON backtest_comments(backtest_id, id);
CREATE INDEX backtest_comments_user ON backtest_comments(user_id, backtest_id);

-- When a member last read a backtest's comments: newer comments by others
-- are unread.
CREATE TABLE backtest_comment_reads (
 user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 backtest_id bigint NOT NULL REFERENCES backtests(id) ON DELETE CASCADE,
 read_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY (user_id, backtest_id)
);
