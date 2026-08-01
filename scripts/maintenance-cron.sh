#!/usr/bin/env bash
#
# Hit one of the admin maintenance endpoints from the host's crontab.
#
#   maintenance-cron.sh backup-sweep   # retry originals not yet on Drive
#   maintenance-cron.sh db-backup      # snapshot + rotate + copy DB off-site
#
# The app container does not publish port 3000 to the host, so this goes in via
# `docker exec` rather than curling localhost. It reads SWEEP_SECRET from the
# container's own environment, so the secret never appears in crontab, in the
# process list, or in this script.
#
set -euo pipefail

CONTAINER="${HEIRLOOM_CONTAINER:-heirloom-audio}"
ENDPOINT="${1:-}"

case "$ENDPOINT" in
  backup-sweep|db-backup) ;;
  *)
    echo "usage: $(basename "$0") <backup-sweep|db-backup>" >&2
    exit 2
    ;;
esac

docker exec "$CONTAINER" node -e '
  const endpoint = process.argv[1];
  const secret = process.env.SWEEP_SECRET;
  if (!secret) {
    console.error("SWEEP_SECRET is not set in the container — endpoint is disabled");
    process.exit(1);
  }
  fetch(`http://127.0.0.1:3000/api/admin/${endpoint}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${secret}` },
  })
    .then(async (res) => {
      console.log(`${new Date().toISOString()} ${endpoint} ${res.status} ${await res.text()}`);
      process.exit(res.ok ? 0 : 1);
    })
    .catch((err) => {
      console.error(`${new Date().toISOString()} ${endpoint} failed: ${err.message}`);
      process.exit(1);
    });
' "$ENDPOINT"
