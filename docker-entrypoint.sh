#!/bin/sh
set -e

echo "🎙 HeirloomAudio starting..."

# Reconcile migration names recorded before folders were zero-padded, and clear
# any migration left unfinished by a previous failed start. Without this, a
# database migrated before that rename makes every deploy abort with P3009.
# No-op on a healthy or brand-new database.
echo "Checking migration history..."
node /app/prisma/repair-migration-names.mjs

# Run DB migrations
echo "Running database migrations..."
node /app/node_modules/prisma/build/index.js migrate deploy --schema=/app/prisma/schema.prisma

echo "Starting server..."
exec node server.js
