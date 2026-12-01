#!/usr/bin/env bash
set -euo pipefail

# Install fixture/ on the isolated daemon, then open its Wide tab on Android.
# The scroll view must be at its initial offset, with both sidebars closed.
session=${1:?Open the Wide panel with both sidebars closed and the scroll view at its left edge.}
output_dir=${2:?Pass an artifact directory.}
mkdir -p "$output_dir"

ad() {
  agent-device --session "$session" "$@"
}

ad snapshot --json > "$output_dir/before.json"
if ! jq -e 'any(.data.nodes[]; .label == "Open Explorer sidebar")
  and all(.data.nodes[]; .label != "Close Explorer sidebar" and .label != "Close sidebar")' \
  "$output_dir/before.json" >/dev/null; then
  echo "Open the Wide panel with both sidebars closed." >&2
  exit 2
fi
read -r start_x start_y distance < <(jq -er '
  .data.nodes[]
  | select(.label == "Swipe horizontally across this text.")
  | .rect
  | select(.x > 0 and .width > 0)
  | [(.x + .width * 0.85 | floor), (.y + .height / 2 | floor), (-.width * 0.75 | floor)]
  | @tsv
' "$output_dir/before.json")
ad gesture pan "$start_x" "$start_y" "$distance" 0 105
ad snapshot --json > "$output_dir/after.json"

if jq -e 'any(.data.nodes[]; .label == "Close Explorer sidebar")' "$output_dir/after.json" >/dev/null; then
  echo "Explorer opened after a swipe that started on the plugin scroller."
  exit 1
fi

if ! jq -en --slurpfile before "$output_dir/before.json" --slurpfile after "$output_dir/after.json" '
  def text_rect:
    first(.data.nodes[] | select(.label == "Swipe horizontally across this text.") | .rect);
  def panel_visible:
    any(.data.nodes[]; .kind == "horizontalscrollview")
    and any(.data.nodes[]; .label == "Outside the scroller");
  ($before[0] | text_rect) as $initial
  | (($after[0] | text_rect) // {x: 0, width: 0}) as $final
  | ($after[0] | panel_visible)
    and ($final.x < $initial.x or $final.width < $initial.width)
' >/dev/null; then
  echo "The first line did not move after a swipe across the plugin scroller."
  exit 1
fi

echo "The panel scrolled and Explorer stayed closed."
