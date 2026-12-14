#!/bin/zsh
set -eu
cd "${0:A:h}/../.."
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
exec /usr/bin/nice -n 10 node scripts/install-mac.mjs --build --open
