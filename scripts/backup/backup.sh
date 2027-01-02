#!/usr/bin/env bash
# 暮盤's backups (user, 2027-01-02; docs/backup.md): every night what cannot be
# had again, every Sunday the whole database, in a folder of another disk.
#
#   backup.sh                                by the clock: what the container runs
#   backup.sh daily | weekly                 one now
#   backup.sh check  <daily|weekly>/<date>   reads a backup through
#   backup.sh restore weekly/<date> [daily/<date>]
#                                            into a new database, $RESTORE_DATABASE
set -uo pipefail
export TZ=Asia/Taipei PGHOST="${PGHOST:-postgres}" PGUSER="${PGUSER:-twstock}" PGDATABASE="${PGDATABASE:-twstock}"
root="${BACKUP_ROOT:-/backup}" secrets="${BACKUP_SECRETS:-/secrets}" config="${BACKUP_CONFIG:-/config}"
keep_daily="${BACKUP_KEEP_DAILY:-14}" keep_weekly="${BACKUP_KEEP_WEEKLY:-3}" jobs="${BACKUP_JOBS:-3}"
# Without this file the disk is not there: what would be written would go into
# the virtual machine's own disk.
mark="$root/.twstock-backup"

# The tables whose rows the sources have, or a calculation makes again: 260 of
# the database's 278 GB. A table made later is in the nightly backup until it is
# named here.
large=(dataset_records raw_data raw_revisions broker_branch_archives broker_branch_daily broker_branch_days broker_daily
  official_minutes finmind_minute_ticks minute_evidence_checks market_bars prices shares institutional dealer_history
  valuation_days foreign_trust_ranks coverage quality_checks job_items
  backtest_bars backtest_inputs signals screening_results)
# The same, in a part for each day.
parted=(sampled_minutes)

say() { echo "$(date '+%F %T') $*"; }
sql() { psql -X -q -A -t -v ON_ERROR_STOP=1 "$@"; }
name_of() { [ "$1" = daily ] && echo 每日備份 || echo 每週完整備份; }
dated='^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
# The days there is a finished backup of, the latest last.
finished() { local d; for d in "$root/$1"/*/; do d="${d%/}"; [[ "${d##*/}" =~ $dated ]] && [ -f "$d/manifest.json" ] && echo "${d##*/}" || true; done | sort; }

# What became of it, for the notices (internal/notify/backups.go).
begin() { sql -v kind="$1" <<<"INSERT INTO backup_runs(kind) VALUES(:'kind') RETURNING id" 2>/dev/null || true; }
finish() { # id state path bytes error
  [ -n "$1" ] || return 0
  sql -v id="$1" -v state="$2" -v path="$3" -v bytes="${4:-0}" -v error="${5:-}" >/dev/null 2>&1 \
    <<<"UPDATE backup_runs SET state=:'state',finished_at=now(),path=:'path',bytes=:'bytes'::bigint,error=:'error' WHERE id=:'id'::bigint" || true
}

free_gb() { echo $(( $(df -k --output=avail "$root" | tail -1) / 1048576 )); }

# Whether a folder's dump can be read from its first byte to its last.
readable() {
  local dir="$1" tables
  if [ -d "$dir/database" ]; then
    find "$dir/database" -name '*.zst' -print0 | xargs -0 -r -P 4 -n 4 zstd -tq || return 1
    tables="$(pg_restore --list "$dir/database" | grep -c ' TABLE DATA ')" || return 1
    # Each table's rows are a file of their own.
    [ "$tables" -gt 0 ] && [ "$(find "$dir/database" -name '*.dat.zst' | wc -l)" -ge "$tables" ]
  else
    pg_restore -f /dev/null "$dir/database.dump"
  fi
}

prune() {
  local kind="$1" keep="$2" day
  finished "$kind" | head -n "-$keep" | while read -r day; do
    say "刪除超過保留份數的${kind}/$day"
    rm -rf -- "${root:?}/$kind/$day"
  done
}

backup() {
  local kind="$1" day dir part log id why='' began need t args=() until
  day="$(date +%F)" dir="$root/$kind/$day" part="$root/$kind/$day.partial" log=/tmp/backup.log began="$(date +%s)"
  id="$(begin "$kind")"
  : >"$log"
  if [ ! -f "$mark" ]; then why='找不到備份資料夾，請確認 D 槽還在'
  elif [ ! -s "$secrets/master.key" ] || [ ! -s "$config/.env" ]; then why='找不到主密鑰或環境設定'
  else
    need=3
    if [ "$kind" = weekly ]; then
      need="$(finished weekly | tail -1)"
      need=$(( $( [ -n "$need" ] && du -sk "$root/weekly/$need" | cut -f1 || echo 62914560 ) * 5 / 4 / 1048576 ))
    fi
    need="${BACKUP_NEED_GB:-$need}"
    [ "$(free_gb)" -ge "$need" ] || why="備份的硬碟只剩 $(free_gb) GB，需要 $need GB"
  fi
  if [ -z "$why" ]; then
    say "開始$(name_of "$kind")"
    rm -rf -- "$part"; mkdir -p "$part"
    cp "$secrets/master.key" "$config/.env" "$part/" || why='主密鑰或環境設定複製失敗'
  fi
  if [ -z "$why" ]; then
    # A table that something is changing is not waited for all night: what reads
    # it would wait behind the backup.
    args=(--lock-wait-timeout=60000 --no-password)
    if [ "$kind" = daily ]; then
      for t in "${large[@]}"; do args+=(--exclude-table-data="public.$t"); done
      for t in "${parted[@]}"; do args+=(--exclude-table-data-and-children="public.$t"); done
      timeout 3600 nice -n 19 pg_dump "${args[@]}" -Fc -Z zstd:6 -f "$part/database.dump" 2>"$log" || why='匯出資料庫失敗'
    else
      # Done before the market opens, or not today.
      until=$(( $(date -d "$day 08:00" +%s) - $(date +%s) )); [ "$until" -gt 600 ] || until=14400
      timeout "$until" nice -n 19 pg_dump "${args[@]}" -Fd -j "$jobs" -Z zstd:3 -f "$part/database" 2>"$log" || why='匯出資料庫失敗'
    fi
  fi
  if [ -z "$why" ]; then readable "$part" 2>>"$log" || why='備份檔讀回來檢查時有錯'; fi
  if [ -n "$why" ]; then
    why="$why$(tail -n 1 "$log" | cut -c1-200 | sed 's/^/：/')"
    say "$(name_of "$kind")沒有完成：$why"
    [ -f "$mark" ] && rm -rf -- "$part"
    finish "$id" failed '' 0 "$why"
    return 1
  fi
  local bytes; bytes="$(du -sb "$part" | cut -f1)"
  printf '{"kind":"%s","date":"%s","started_at":"%s","finished_at":"%s","bytes":%s,"database_bytes":%s,"server":"%s"}\n' "$kind" "$day" \
    "$(date -d "@$began" -Iseconds)" "$(date -Iseconds)" "$bytes" "$(sql -c "SELECT pg_database_size(current_database())")" "$(sql -c 'SHOW server_version')" >"$part/manifest.json"
  # One made earlier on the same day goes when this one is in its place.
  [ -d "$dir" ] && mv -- "$dir" "$dir.old.partial"
  mv -- "$part" "$dir" && rm -rf -- "$dir.old.partial"
  finish "$id" done "$kind/$day" "$bytes"
  say "$(name_of "$kind")完成：$kind/$day，$(numfmt --to=iec "$bytes")，$(( $(date +%s) - began )) 秒"
  if [ "$kind" = daily ]; then prune daily "$keep_daily"; else prune weekly "$keep_weekly"; fi
}

# A failed one is tried again half an hour later, three times a night.
declare -A tries=() tried=()
may() {
  local key="$1/$(date +%F)"
  [ "${tries[$key]:-0}" -lt 3 ] && [ $(( $(date +%s) - ${tried[$key]:-0} )) -ge 1800 ] || return 1
  tries[$key]=$(( ${tries[$key]:-0} + 1 )) tried[$key]="$(date +%s)"
}

# What should be made now: the day's from 01:30 on, whenever the computer is on;
# the week's from Sunday 02:00 on, in the night only.
due() {
  local now day sunday last
  now=$(( 10#$(date +%H%M) )) day="$(date +%F)"
  if [ "$now" -ge 130 ] && [ "$(finished daily | tail -1)" != "$day" ]; then echo daily; return; fi
  sunday="$(date -d "-$(date +%w) day" +%F)" last="$(finished weekly | tail -1)"
  [ "$now" -ge 200 ] && [ "$now" -lt 400 ] && [[ "$last" < "$sunday" ]] && echo weekly
}

clock() {
  say "自動備份已啟動：每天 01:30、每週日 02:00，保留每日 $keep_daily 份、每週 $keep_weekly 份"
  # What a restart of the computer broke off.
  sql -c "UPDATE backup_runs SET state='failed',finished_at=now(),error='備份到一半時停止（電腦或容器重新啟動）' WHERE state='running'" >/dev/null 2>&1
  [ -f "$mark" ] && rm -rf -- "$root"/daily/*.partial "$root"/weekly/*.partial
  local kind
  while :; do
    kind="$(due)"
    [ -n "$kind" ] && may "$kind" && backup "$kind"
    sleep 60 & wait $!
  done
}

# A week's whole backup with a later night's over it, into a database of its
# own: the site's is not touched. What both have is the night's; the large
# tables are the week's.
restore() {
  local week="$root/$1" night="${2:+$root/$2}" to="${RESTORE_DATABASE:-twstock_restored}" list=/tmp/restore.list
  [ -d "$week/database" ] || { say "找不到每週備份 $1"; return 1; }
  [ -z "$night" ] || [ -f "$night/database.dump" ] || { say "找不到每日備份 $2"; return 1; }
  [ -z "$(sql -d postgres -v to="$to" <<<"SELECT 1 FROM pg_database WHERE datname=:'to'")" ] || { say "資料庫 $to 已經存在，請換一個名稱（RESTORE_DATABASE）"; return 1; }
  sql -d postgres -v to="$to" <<<'CREATE DATABASE :"to"' || return 1
  local into=(pg_restore --no-owner --exit-on-error -d "$to")
  if [ -z "$night" ]; then
    say "還原 $1 到 $to"
    "${into[@]}" -j "$jobs" "$week/database" && say "還原完成：$to"
    return
  fi
  say "還原 $2（資料表結構與小的資料表）到 $to"
  "${into[@]}" --section=pre-data "$night/database.dump" && "${into[@]}" --section=data "$night/database.dump" || return 1
  say "還原 $1 裡的大型資料表"
  # Of those, the ones the night has the table of and no rows.
  sql -d "$to" -c "SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind='r'" | sort >/tmp/restore.there
  pg_restore --list "$night/database.dump" | sed -n 's/.* TABLE DATA public \([^ ]*\) .*/\1/p' | sort >/tmp/restore.night
  pg_restore --list "$week/database" | grep ' TABLE DATA public ' | while read -r line; do
    t="$(sed -n 's/.* TABLE DATA public \([^ ]*\) .*/\1/p' <<<"$line")"
    grep -qxF -- "$t" /tmp/restore.there && ! grep -qxF -- "$t" /tmp/restore.night && echo "$line"
  done >"$list"
  "${into[@]}" -j "$jobs" --data-only -L "$list" "$week/database" || return 1
  say '建立索引'
  pg_restore --list --section=post-data "$night/database.dump" | grep -v '^;' >/tmp/restore.post
  grep -v ' FK CONSTRAINT ' /tmp/restore.post >"$list"; "${into[@]}" -j "$jobs" -L "$list" "$night/database.dump" || return 1
  # Rows of the week's whose owner was deleted since (a run, a backtest), and the
  # night's of a task that is not in the week's yet.
  local foreign; foreign="$(pg_restore -f - --section=post-data "$night/database.dump" | tr '\n' ' ' | grep -oE 'ALTER TABLE ONLY public\.[a-z_0-9]+ +ADD CONSTRAINT [a-z_0-9]+ FOREIGN KEY \([^)]*\) REFERENCES public\.[a-z_0-9]+\([^)]*\)')"
  sed -nE 's/ALTER TABLE ONLY public\.([a-z_0-9]+) +ADD CONSTRAINT [a-z_0-9]+ FOREIGN KEY \(([^)]*)\) REFERENCES public\.([a-z_0-9]+)\(([^)]*)\)/\1|\2|\3|\4/p' <<<"$foreign" >/tmp/restore.foreign
  local child mine parent theirs on given i m p gone=1
  # Until nothing is left without its owner: one may have been another's.
  while [ "$gone" -gt 0 ]; do
    gone=0
    while IFS='|' read -r child mine parent theirs; do
      grep -qxF -- "$child" /tmp/restore.night && grep -qxF -- "$parent" /tmp/restore.night && continue
      on='' given=''
      IFS=', ' read -ra m <<<"$mine"; IFS=', ' read -ra p <<<"$theirs"
      for i in "${!m[@]}"; do on+="${on:+ AND }p.${p[$i]}=c.${m[$i]}" given+="${given:+ AND }c.${m[$i]} IS NOT NULL"; done
      n="$(sql -d "$to" -c "WITH d AS (DELETE FROM public.$child c WHERE $given AND NOT EXISTS (SELECT 1 FROM public.$parent p WHERE $on) RETURNING 1) SELECT count(*) FROM d")" || return 1
      [ "$n" = 0 ] || say "$child 有 $n 列找不到對應的 $parent，不保留"
      gone=$(( gone + n ))
    done </tmp/restore.foreign
  done
  grep ' FK CONSTRAINT ' /tmp/restore.post >"$list"; "${into[@]}" -L "$list" "$night/database.dump" || return 1
  sql -d "$to" -c 'ANALYZE' && say "還原完成：$to"
}

case "${1:-clock}" in
  clock) clock ;;
  daily | weekly) backup "$1" ;;
  check) if readable "$root/${2:?}"; then say "$2 讀得完整"; else say "$2 有問題"; exit 1; fi ;;
  restore) restore "${2:?}" "${3:-}" ;;
  *) echo '用法：backup.sh [daily|weekly|check <備份>|restore weekly/<日期> [daily/<日期>]]' >&2; exit 2 ;;
esac
