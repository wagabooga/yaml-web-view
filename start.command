#!/bin/sh
# Double-click this file to start the status page and open it.
# The page runs for as long as this Terminal window stays open.
cd "$(dirname "$0")" || exit 1
NODE=/opt/homebrew/bin/node
[ -x "$NODE" ] || NODE=node
( sleep 1; open http://localhost:4747 ) &
echo "Status page: http://localhost:4747  (close this window, or press Ctrl+C, to stop it)"
exec "$NODE" server.js
