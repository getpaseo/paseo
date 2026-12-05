#!/usr/bin/env bash
set -euo pipefail

# Start with Claude's provider details open on a connected Android device.
# Open the app with agent-device --no-test-ime so the software keyboard is visible.
SESSION="${AGENT_DEVICE_SESSION:-default}"
SERIAL="${ANDROID_SERIAL:-$(adb devices | awk '/\tdevice$/ {print $1; exit}')}"
device() {
  agent-device --session "$SESSION" "$@"
}

MODEL_HINT="e.g. openai/gpt-5"
MODEL_FIELD="label=\"$MODEL_HINT\" role=text-field"

open_sheet() {
  device press 'label="Add model" role=button' --settle
  device wait "$MODEL_FIELD" 15000
}

keyboard_shown() {
  adb -s "$SERIAL" shell dumpsys input_method | grep 'mInputShown=true' >/dev/null
}

focus_model_field() {
  device press "$MODEL_FIELD" --settle
  if ! keyboard_shown; then
    echo "The software keyboard did not open." >&2
    exit 1
  fi
}

model_field_bounds() {
  device snapshot -i --json | jq -ce --arg hint "$MODEL_HINT" '
    .data.nodes[] | select(.label == $hint and .kind == "text-field" and .visibleToUser) | .rect
  '
}

open_sheet
focus_model_field

# This press fails if the keyboard covers the button.
device press 'label="Cancel" role=button'
device wait absent "$MODEL_FIELD" 15000

open_sheet
resting_bounds=$(model_field_bounds)
focus_model_field
device back --system --settle
if keyboard_shown; then
  echo "Android Back did not dismiss the keyboard." >&2
  exit 1
fi
restored_bounds=$(model_field_bounds)
if [[ "$restored_bounds" != "$resting_bounds" ]]; then
  echo "Model ID did not return to its resting bounds: $restored_bounds instead of $resting_bounds." >&2
  exit 1
fi
device press 'label="Cancel" role=button'
device wait absent "$MODEL_FIELD" 15000
