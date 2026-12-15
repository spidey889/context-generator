set -euo pipefail
if [[ "$VERCEL_ENV" == preview && "$VERCEL_GIT_COMMIT_REF" == codex/opencode-summary-preview ]]; then
  tmp=$(mktemp -d)
  cd "$tmp"
  curl -fsSL --retry 2 https://github.com/anomalyco/opencode/releases/download/v1.19.6/opencode-linux-x64.tar.gz -o cli.tar.gz
  echo '47734e08968b30cc22a0bffb6d9feeed76ad4aa743213a12122040392d09a057  cli.tar.gz' | sha256sum -c -
  tar -xzf cli.tar.gz
  gzip -1c opencode > "$OLDPWD/lib/preview-cli.gz"
fi
