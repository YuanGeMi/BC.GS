#!/bin/sh
set -eu
media="${MEDIA_DIR:-/app/media}"
mkdir -p "$media"
chown node:node "$media"
chmod 755 "$media"
exec setpriv --reuid=node --regid=node --init-groups -- "$@"
