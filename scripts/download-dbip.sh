#!/bin/sh
# Downloads one of DB-IP's free Lite databases (CC BY 4.0) to the given path:
#   download-dbip.sh country [path]  IP to Country Lite, about 8 MB, default packages/server/data/dbip-country-lite.mmdb
#   download-dbip.sh asn [path]      IP to ASN Lite, about 5 MB compressed, default packages/server/data/dbip-asn-lite.mmdb
# DB-IP publishes them monthly; early in a month the new file may not exist yet, so this falls
# back to last month's. Used by `make dev` and the Docker build. POSIX sh, so it runs on Alpine
# (busybox wget).
set -eu
cd "$(dirname "$0")/.."
case ${1:-} in
  country | asn) EDITION=$1 ;;
  *) echo "Usage: $0 country|asn [path]" >&2; exit 2 ;;
esac
OUT=${2:-packages/server/data/dbip-$EDITION-lite.mmdb}
mkdir -p "$(dirname "$OUT")"

this_month=$(date -u +%Y-%m)
# The 1st of this month minus one day is in last month (busybox and GNU date both take @epoch).
first=$(date -u -d "$(date -u +%Y-%m-01)" +%s 2>/dev/null || date -u -j -f %Y-%m-%d "$(date -u +%Y-%m-01)" +%s)
last_month=$(date -u -d "@$((first - 86400))" +%Y-%m 2>/dev/null || date -u -r "$((first - 86400))" +%Y-%m)

for month in "$this_month" "$last_month"; do
  url="https://download.db-ip.com/free/dbip-$EDITION-lite-$month.mmdb.gz"
  if wget -q -O "$OUT.gz" "$url" 2>/dev/null || curl -fsSL -o "$OUT.gz" "$url" 2>/dev/null; then
    gunzip -f "$OUT.gz"
    echo "DB-IP $EDITION database $month written to $OUT"
    exit 0
  fi
  rm -f "$OUT.gz"
done
echo "Could not download the DB-IP $EDITION database" >&2
exit 1
