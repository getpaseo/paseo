#!/usr/bin/env bash
set -euo pipefail

# Start with Claude's provider details open on a connected Android device.
# Open the app with agent-device --no-test-ime so the software keyboard is visible.
SESSION="${AGENT_DEVICE_SESSION:-default}"
SERIAL="${ANDROID_SERIAL:-$(adb devices | awk '/\tdevice$/ {print $1; exit}')}"
device() {
  agent-device --session "$SESSION" "$@"
}

device press 'label="Add model" role=button'
device wait 'label="e.g. openai/gpt-5" role=text-field' 5000
device press 'label="e.g. openai/gpt-5" role=text-field' --settle
if ! adb -s "$SERIAL" shell dumpsys input_method | grep 'mInputShown=true' >/dev/null; then
  echo "The software keyboard did not open." >&2
  exit 1
fi

# This press fails if the keyboard covers the button.
device press 'label="Cancel" role=button'
device wait absent 'label="e.g. openai/gpt-5" role=text-field' 5000
