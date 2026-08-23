#!/bin/sh
# Reconciles the container's user with the plugin directory's owner.
#
# The plugin directory is the one path this app must be able to *write* that is
# normally a bind mount from the host, and a bind mount carries the host's
# numeric ownership straight through — the image's own `chown` is shadowed by
# it. Nothing inside the container can chown it back, either: those are files in
# somebody's checkout, and rewriting their ownership as a side effect of
# starting a container would be a genuinely hostile thing to do.
#
# So the user moves to the directory rather than the directory to the user:
# whoever owns the plugin directory is who the server runs as.

set -e

PLUGIN_DIR="${PLUGIN_DIR:-/app/plugins}"
DATA_DIR="$(dirname "${DATABASE_PATH:-/app/data/symbiotic.db}")"

# An explicit `user:` in compose (or `--user`) is a decision already made, and
# we are unprivileged and cannot revisit it. Run as asked.
if [ "$(id -u)" != 0 ]; then
  exec "$@"
fi

mkdir -p "$PLUGIN_DIR" "$DATA_DIR" /app/.next/cache

uid="$(stat -c %u "$PLUGIN_DIR")"
gid="$(stat -c %g "$PLUGIN_DIR")"

if [ "$uid" = 0 ]; then
  # Only root can write a root-owned directory, so this is the one case where
  # adopting the owner means staying root. Say so — it is a real downgrade, and
  # it is fixed on the host (`chown` the checkout) rather than in here.
  echo "> warning: $PLUGIN_DIR is owned by root, so the server is running as root." >&2
  echo ">          chown it to a non-root user on the host to avoid this." >&2
  exec "$@"
fi

# Everything that is *not* the bind mount has to follow us to that uid. A named
# volume takes its ownership from the image directory underneath it, which is
# node:node, so without this the plugin folder becomes writable and the notes
# database stops being.
chown -R "$uid:$gid" "$DATA_DIR" /app/.next/cache 2>/dev/null || true

# `--clear-groups` rather than `--init-groups`: the target uid is whatever the
# host checkout happens to be owned by and usually has no /etc/passwd entry
# here, which is exactly the lookup `--init-groups` would fail on.
exec setpriv --reuid="$uid" --regid="$gid" --clear-groups "$@"
