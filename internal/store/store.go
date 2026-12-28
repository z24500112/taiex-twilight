package store

import (
	"context"
	"embed"
	"encoding/json"
	"fmt"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"os"
	"strconv"
	"time"
)

//go:embed migrations/*.sql
var migrations embed.FS

type Store struct{ DB *pgxpool.Pool }

func Open(ctx context.Context, url string) (*Store, error) {
	c, e := pgxpool.ParseConfig(url)
	if e != nil {
		return nil, e
	}
	c.MaxConns = 12
	if n, err := strconv.Atoi(os.Getenv("DB_POOL_MAX")); err == nil && n >= 12 && n <= 32 {
		c.MaxConns = int32(n)
	}
	c.ConnConfig.RuntimeParams["timezone"] = "Asia/Taipei"
	// Compiling a query took longer than running it: 0.6 s of the 0.85 s of the
	// job progress every open page asks for, half of each stock a screening loads.
	c.ConnConfig.RuntimeParams["jit"] = "off"
	db, e := pgxpool.NewWithConfig(ctx, c)
	if e != nil {
		return nil, e
	}
	if e = db.Ping(ctx); e != nil {
		db.Close()
		return nil, e
	}
	s := &Store{DB: db}
	if e = s.Migrate(ctx); e != nil {
		db.Close()
		return nil, e
	}
	return s, nil
}
func (s *Store) Migrate(ctx context.Context) error {
	conn, e := s.DB.Acquire(ctx)
	if e != nil {
		return e
	}
	defer conn.Release()
	if _, e = conn.Exec(ctx, "SELECT pg_advisory_lock(7712301)"); e != nil {
		return e
	}
	defer conn.Exec(context.Background(), "SELECT pg_advisory_unlock(7712301)")
	if _, e = conn.Exec(ctx, "CREATE TABLE IF NOT EXISTS schema_migrations(name text PRIMARY KEY, applied_at timestamptz DEFAULT now())"); e != nil {
		return e
	}
	entries, e := migrations.ReadDir("migrations")
	if e != nil {
		return e
	}
	for _, f := range entries {
		var exists bool
		if e = conn.QueryRow(ctx, "SELECT EXISTS(SELECT 1 FROM schema_migrations WHERE name=$1)", f.Name()).Scan(&exists); e != nil {
			return e
		}
		if exists {
			continue
		}
		body, e := migrations.ReadFile("migrations/" + f.Name())
		if e != nil {
			return e
		}
		tx, e := conn.Begin(ctx)
		if e != nil {
			return e
		}
		if _, e = tx.Exec(ctx, string(body)); e == nil {
			_, e = tx.Exec(ctx, "INSERT INTO schema_migrations(name) VALUES($1)", f.Name())
		}
		if e != nil {
			tx.Rollback(ctx)
			return fmt.Errorf("migration %s: %w", f.Name(), e)
		}
		if e = tx.Commit(ctx); e != nil {
			return e
		}
	}
	return nil
}
func (s *Store) JSON(ctx context.Context, q string, args ...any) ([]map[string]any, error) {
	rows, e := s.DB.Query(ctx, q, args...)
	if e != nil {
		return nil, e
	}
	defer rows.Close()
	out := []map[string]any{}
	for rows.Next() {
		var b []byte
		if e = rows.Scan(&b); e != nil {
			return nil, e
		}
		var m map[string]any
		if e = json.Unmarshal(b, &m); e != nil {
			return nil, e
		}
		out = append(out, m)
	}
	return out, rows.Err()
}
func (s *Store) Revision(ctx context.Context) (int64, error) {
	var v int64
	e := s.DB.QueryRow(ctx, "SELECT nextval('data_revision_seq')").Scan(&v)
	return v, e
}
func (s *Store) CurrentRevision(ctx context.Context) int64 {
	var v int64
	s.DB.QueryRow(ctx, "SELECT last_value FROM data_revision_seq").Scan(&v)
	return v
}
func (s *Store) Queue(ctx context.Context, kind string, params any, user *int64) (int64, error) {
	b, _ := json.Marshal(params)
	var id int64
	e := s.DB.QueryRow(ctx, "INSERT INTO jobs(kind,params,created_by) VALUES($1,$2,$3) RETURNING id", kind, b, user).Scan(&id)
	return id, e
}
func Raw(ctx context.Context, tx pgx.Tx, source, dataset, symbol, date string, payload any, rev int64) error {
	b, e := json.Marshal(payload)
	if e != nil {
		return e
	}
	_, e = tx.Exec(ctx, `INSERT INTO raw_revisions(source,dataset,symbol,date,payload,revision,fetched_at)
 SELECT source,dataset,symbol,date,payload,revision,fetched_at FROM raw_data
 WHERE source=$1 AND dataset=$2 AND symbol=$3 AND date=$4 AND payload<>$5::jsonb`, source, dataset, symbol, date, b)
	if e != nil {
		return e
	}
	_, e = tx.Exec(ctx, `INSERT INTO raw_data(source,dataset,symbol,date,payload,revision) VALUES($1,$2,$3,$4,$5,$6)
 ON CONFLICT(source,dataset,symbol,date) DO UPDATE SET payload=excluded.payload,revision=excluded.revision,fetched_at=now()
 WHERE raw_data.payload<>excluded.payload`, source, dataset, symbol, date, b, rev)
	return e
}
func TaipeiNow() time.Time { loc, _ := time.LoadLocation("Asia/Taipei"); return time.Now().In(loc) }
