#!/usr/bin/env bash
# Tries backup.sh on a database of its own with the live schema (docs/backup.md):
# bash scripts/backup/test.sh <a file of `pg_dump --schema-only`>
set -euo pipefail
export MSYS_NO_PATHCONV=1
here="$(cd "$(dirname "$0")" && pwd -W 2>/dev/null || pwd)" schema="$1" net=backup-qa-net pg=backup-qa-db box=backup-qa-box
clean() { docker rm -f $box $pg >/dev/null 2>&1 || true; docker network rm $net >/dev/null 2>&1 || true; }
clean; trap clean EXIT
docker network create $net >/dev/null
docker run -d --name $pg --network $net --tmpfs /var/lib/postgresql:size=2g -e POSTGRES_PASSWORD=qa -e POSTGRES_USER=twstock -e POSTGRES_DB=twstock postgres:18-bookworm >/dev/null
docker run -d --init --name $box --network $net --tmpfs /backup:size=600m --tmpfs /secrets --tmpfs /config -e PGHOST=$pg -e PGPASSWORD=qa -e BACKUP_KEEP_DAILY=2 -e BACKUP_KEEP_WEEKLY=2 -e BACKUP_NEED_GB=0 \
  -v "$here/backup.sh:/app/backup.sh:ro" --entrypoint sleep postgres:18-bookworm infinity >/dev/null
until docker exec $box pg_isready -q -h $pg -U twstock; do sleep 1; done; sleep 2
db() { docker exec -i $pg psql -X -q -At -v ON_ERROR_STOP=1 -U twstock "$@"; }
run() { docker exec $box bash /app/backup.sh "$@"; }
box() { docker exec $box bash -c "$1"; }
want() { [ "$2" = "$3" ] && echo "ok   $1" || { echo "FAIL $1: $2，應該是 $3"; exit 1; }; }
db <"$schema" >/dev/null
db <<'SQL'
INSERT INTO instruments(symbol,name,market,kind) VALUES('2330','台積電','twse','stock');
INSERT INTO users(username,password_hash,role,status) SELECT 'u'||n,'x','member','active' FROM generate_series(1,5) n;
CREATE TABLE sampled_minutes_20300101 PARTITION OF sampled_minutes FOR VALUES FROM ('2030-01-01') TO ('2030-01-02');
INSERT INTO sampled_minutes(date,symbol,minute,session,open,high,low,close,first_at,last_at) VALUES('2030-01-01','2330','2030-01-01 09:00+08','regular',1,1,1,1,now(),now());
-- Far more than a pipe holds, behind the last of the large tables.
CREATE TABLE zz_tail(t text); INSERT INTO zz_tail SELECT md5(random()::text)||md5(random()::text) FROM generate_series(1,200000);
INSERT INTO jobs(kind,state) SELECT 'datasets','completed' FROM generate_series(1,4);
INSERT INTO job_items(job_id,dataset,start_date,end_date) SELECT id,'a','2026-12-30','2026-12-30' FROM jobs;
SQL

# The disk is not there.
run daily >/dev/null 2>&1 && exit 1
want '沒有記號檔時不寫入' "$(box 'ls /backup | wc -l')" 0
want '失敗有記錄' "$(db -c "SELECT state||' '||left(error,8) FROM backup_runs ORDER BY id DESC LIMIT 1")" 'failed 找不到備份資料夾'
box 'touch /backup/.twstock-backup; head -c 32 /dev/urandom >/secrets/master.key; echo A=1 >/config/.env'

docker exec -e BACKUP_NEED_GB=5000 $box bash /app/backup.sh weekly >/dev/null && exit 1
want '空間不夠就不備份' "$(db -c "SELECT left(error,8) FROM backup_runs ORDER BY id DESC LIMIT 1")" '備份的硬碟只剩 '
run weekly; run daily
today="$(docker exec -e TZ=Asia/Taipei $box date +%F)"
want '每週備份讀得完整' "$(run check weekly/$today | grep -c 讀得完整)" 1
want '每日備份讀得完整' "$(run check daily/$today | grep -c 讀得完整)" 1
want '主密鑰與設定一起保存' "$(box "cmp /secrets/master.key /backup/weekly/$today/master.key && cmp /config/.env /backup/daily/$today/.env && echo same")" same
want '完成有記錄' "$(db -c "SELECT count(*) FROM backup_runs WHERE state='done' AND bytes>0")" 2

# Later: a member more, a job deleted with its items, a new column and a new day.
db <<'SQL'
INSERT INTO users(username,password_hash,role,status) VALUES('later','x','member','active');
DELETE FROM job_items WHERE job_id=(SELECT min(id) FROM jobs); DELETE FROM jobs WHERE id=(SELECT min(id) FROM jobs);
INSERT INTO job_items(job_id,dataset,start_date,end_date) SELECT max(id),'b','2026-12-31','2026-12-31' FROM jobs;
INSERT INTO postclose_shared_items SELECT '2026-12-31','a','b',job_id,'2330','b','2026-12-31',id FROM job_items WHERE dataset='b';
ALTER TABLE users ADD COLUMN qa_new text DEFAULT 'n';
ALTER TABLE job_items ADD COLUMN qa_new text DEFAULT 'n';
CREATE TABLE sampled_minutes_20300102 PARTITION OF sampled_minutes FOR VALUES FROM ('2030-01-02') TO ('2030-01-03');
SQL
run daily
want '同一天再備份只留一份' "$(box 'ls /backup/daily | wc -l')" 1
run restore weekly/$today daily/$today
r() { db -d twstock_restored -c "$1"; }
want '會員是每日備份的' "$(r 'SELECT count(*) FROM users')" 6
want '大型資料表是每週備份的，少了主人的列不留' "$(r 'SELECT count(*) FROM job_items')" 3
want '小資料表裡指向沒備份到的列不留' "$(r 'SELECT count(*) FROM postclose_shared_items')" 0
want '分天的資料表一起還原' "$(r 'SELECT count(*) FROM sampled_minutes')" 1
want '後來加的欄位有預設值' "$(r "SELECT count(*) FROM job_items WHERE qa_new='n'")" 3
shape="SELECT md5(string_agg(x,E'\n' ORDER BY x)) FROM (SELECT conrelid::regclass||pg_get_constraintdef(oid) x FROM pg_constraint WHERE connamespace='public'::regnamespace UNION ALL SELECT indexdef FROM pg_indexes WHERE schemaname='public' UNION ALL SELECT table_name||column_name||data_type||coalesce(column_default,'') FROM information_schema.columns WHERE table_schema='public' UNION ALL SELECT tgrelid::regclass||pg_get_triggerdef(oid) FROM pg_trigger WHERE NOT tgisinternal) s"
want '還原後的結構和原本相同' "$(r "$shape")" "$(db -c "$shape")"
want '編號接著原本的' "$(r "SELECT last_value FROM users_id_seq")" "$(db -c 'SELECT last_value FROM users_id_seq')"
want '不會蓋掉已有的資料庫' "$(run restore weekly/$today 2>&1 | grep -c 已經存在)" 1
docker exec -e RESTORE_DATABASE=whole $box bash /app/backup.sh restore weekly/$today >/dev/null
want '只用每週備份也能還原' "$(db -d whole -c 'SELECT (SELECT count(*) FROM users)||$$ $$||(SELECT count(*) FROM job_items)')" '5 4'

# A damaged file is found.
box "f=/backup/weekly/$today/database.dump; cp \$f /tmp/whole; head -c \$(( \$(stat -c %s \$f) * 2 / 3 )) /tmp/whole >\$f"
want '壞掉的備份檔查得出來' "$(run check weekly/$today 2>&1 | grep -c 有問題)" 1

# What is kept, and what is no backup of ours.
box 'for d in 2026-12-01 2026-12-02 2026-12-03; do mkdir -p /backup/daily/$d; echo {} >/backup/daily/$d/manifest.json; done; mkdir -p /backup/daily/我的資料 /backup/daily/2020-01-01; echo a >/backup/daily/我的資料/a'
run daily >/dev/null
want '只留最新兩份，別的東西不動' "$(box 'ls /backup/daily | sort | tr "\n" " "')" "2020-01-01 2026-12-03 $today 我的資料 "

# By the clock: one is made at once when the day has none, and what was broken off is told of.
box "rm -rf /backup/daily/$today /backup/weekly/$today; mkdir -p /backup/weekly/$today.partial"
db -c "INSERT INTO backup_runs(kind) VALUES('weekly')"
docker exec -d $box bash -c 'bash /app/backup.sh >/tmp/clock.txt 2>&1'
for _ in $(seq 1 30); do sleep 1; box "[ -f /backup/daily/$today/manifest.json ]" && break; done || true
want '中斷的備份改成失敗' "$(db -c "SELECT count(*) FROM backup_runs WHERE state='running'")" 0
want '中斷留下的檔案清掉' "$(box "ls /backup/weekly | wc -l")" 0
box 'cat /tmp/clock.txt'
echo 全部通過
