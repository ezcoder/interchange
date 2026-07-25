#!/usr/bin/env bash
set -euo pipefail

RIPCAT_REPO="${1:-}"
[[ "$RIPCAT_REPO" = /* && -d "$RIPCAT_REPO/.git" ]] || {
  echo "usage: install-launch-agent.sh /absolute/path/to/ripcat-checkout" >&2
  exit 2
}
[[ "$RIPCAT_REPO" != *[\&\<\>]* ]] || {
  echo "install-launch-agent.sh: checkout path contains unsupported XML characters" >&2
  exit 2
}

INTERCHANGE_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
RUNNER="$INTERCHANGE_ROOT/examples/ripcat-swell-watch/run-live.sh"
LABEL="ai.interchange.ripcat-swell-watch"
AGENT="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG_DIR="$HOME/.ripcat-ops"
DOMAIN="gui/$(id -u)"

mkdir -p "$(dirname "$AGENT")" "$LOG_DIR"
cat > "$AGENT" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>$RUNNER</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>RIPCAT_REPO</key>
    <string>$RIPCAT_REPO</string>
  </dict>
  <key>WorkingDirectory</key>
  <string>$INTERCHANGE_ROOT</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>30</integer>
  <key>StandardOutPath</key>
  <string>$LOG_DIR/interchange-swell-watch.log</string>
  <key>StandardErrorPath</key>
  <string>$LOG_DIR/interchange-swell-watch.error.log</string>
</dict>
</plist>
EOF

plutil -lint "$AGENT" >/dev/null
/bin/launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
/bin/launchctl bootstrap "$DOMAIN" "$AGENT"
/bin/launchctl kickstart "$DOMAIN/$LABEL"
echo "installed $DOMAIN/$LABEL"
