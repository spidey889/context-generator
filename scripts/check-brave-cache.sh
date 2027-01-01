#!/usr/bin/env bash
set -euo pipefail

# Run unprivileged. A version string alone cannot detect missing resources,
# shared libraries or an unavailable browser sandbox on a new runner image.
cd "$HOME/.cache/cap-brave"
command -v xvfb-run >/dev/null
command -v xauth >/dev/null
[[ -x brave-browser && -s .version ]]
version=$(timeout 5s ./brave --version)
[[ "$version" == "$(<.version)" && "$version" == *"$BRAVE_VERSION"* ]]
profile=$(mktemp -d)
timeout 12s ./brave-browser --headless --disable-background-networking \
  --user-data-dir="$profile" --dump-dom 'data:text/html,<p>brave-ready</p>' | grep -F '<p>brave-ready</p>'
echo "Using cached $version"
