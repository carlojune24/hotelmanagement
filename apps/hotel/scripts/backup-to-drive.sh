#!/bin/bash
# Nightly production backup to Google Drive (runs ON the server from cron).
# Database every day; uploads archive on Fridays (or with --with-uploads).
# Lands in Drive as "<Month YYYY>/mm_hotel-YYYY-MM-DD_HHMM.dump"; a month folder appears only once it has a backup.
# Needs an rclone remote "gdrive" whose root_folder_id is the MMHOTELBACKUP Drive folder.
# Cron (server is UTC; 15:59 UTC = 23:59 Asia/Manila):
#   59 15 * * * $HOME/bin/backup-to-drive.sh >> $HOME/backup-to-drive.log 2>&1
set -euo pipefail
export PATH="$HOME/bin:$PATH"

STAMP=$(TZ=Asia/Manila date +%Y-%m-%d_%H%M)
MONTH=$(TZ=Asia/Manila date +"%B %Y")
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

set -a; . "$HOME/mmhotel/apps/hotel/.env"; set +a
pg_dump -Fc "$DATABASE_URL" > "$WORK/mm_hotel-$STAMP.dump"
pg_restore -l "$WORK/mm_hotel-$STAMP.dump" > /dev/null # refuse to upload an unreadable dump

if [ "$(TZ=Asia/Manila date +%u)" = 5 ] || [ "${1:-}" = --with-uploads ]; then
	tar -C "$HOME" -czf "$WORK/hotel-uploads-$STAMP.tar.gz" hotel-uploads
fi

rclone copy "$WORK" "gdrive:$MONTH"
echo "$(date -Is) backup $STAMP uploaded to '$MONTH'"
