set -euo pipefail
if [[ "$VERCEL_ENV" == preview && "$VERCEL_GIT_COMMIT_REF" == codex/opencode-summary-preview ]]; then
  tmp=$(mktemp -d)
  cd "$tmp"
  curl -fsSL --retry 2 https://github.com/anomalyco/opencode/releases/download/v2.5.1/opencode-linux-x64.tar.gz -o cli.tar.gz
  echo '44fb9fb3de611c98ea42a1f5b5fc016952044f69afafd392b86f867b64291def  cli.tar.gz' | sha256sum -c -
  tar -xzf cli.tar.gz
  gzip -n -1c opencode > "$OLDPWD/lib/preview-cli.gz"
fi
