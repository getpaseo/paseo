#!/usr/bin/env bash
set -euo pipefail

# Open Pi settings from the Android model picker. Scroll the sheet body until
# most of the Models list is visible. Use a host with several Pi models and
# the default shown-models selection.
session="${1:?Pass the agent-device session with the Pi provider sheet open}"
artifacts="${2:-.artifacts/provider-model-scroll}"
mkdir -p "$artifacts"

ad() {
  agent-device "$@" --session "$session"
}

visible_rows() {
  jq -ce '
    .data.nodes as $nodes
    | ($nodes[] | select(.identifier == "provider-discovered-models")) as $list
    | [$nodes[]
        | select((.identifier // "") | startswith("provider-shown-model-"))
        | select(.rect.height > 0 and .rect.y < ($list.rect.y + $list.rect.height))
        | select(.rect.y + .rect.height > $list.rect.y)
        | .label]
    | select(length > 1)
  ' "$1"
}

ad snapshot --json > "$artifacts/before.json"
read -r x y dy < <(jq -er '
  .data.nodes[]
  | select(.identifier == "provider-discovered-models" and .rect.height >= 350)
  | .rect
  | [(.x + .width / 2 | floor), (.y + .height * 0.7 | floor), (-.height * 0.5 | floor)]
  | @tsv
' "$artifacts/before.json") || {
  printf 'Scroll the sheet body until the Models list is visible.\n' >&2
  exit 1
}
before=$(visible_rows "$artifacts/before.json")
ad gesture pan "$x" "$y" 0 "$dy" 580
ad snapshot --json > "$artifacts/after.json"
after=$(visible_rows "$artifacts/after.json")

printf 'Before %s\nAfter  %s\n' "$before" "$after"
first=$(jq -r '.[0]' <<<"$before")
if jq -e --arg first "$first" 'index($first) != null' <<<"$after" >/dev/null; then
  printf 'The first model stayed visible after the upward drag.\n' >&2
  exit 1
fi

model=$(jq -r '.[1]' <<<"$after")
ad press "role=checkbox label=\"$model\"" --settle
ad snapshot --json > "$artifacts/checked.json"
jq -e --arg model "$model" '
  any(.data.nodes[]; .kind == "checkbox" and .label == $model and .checked == true)
' "$artifacts/checked.json" >/dev/null
ad press 'id="provider-shown-models-reset"' --settle
ad snapshot --json > "$artifacts/reset.json"
jq -e --arg model "$model" '
  any(.data.nodes[]; .kind == "checkbox" and .label == $model and .checked == false)
' "$artifacts/reset.json" >/dev/null
