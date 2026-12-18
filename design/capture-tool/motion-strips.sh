#!/bin/sh
# Make a 5x3 tile of frames (one every 3 s) from each desktop-motion.webm -> _motion-strip.jpg (review aid).
cd "$(dirname "$0")/../captures" || exit 1
for v in */desktop-motion.webm */swiftshader-retry/desktop-motion.webm; do
  [ -f "$v" ] || continue
  out="$(dirname "$v")/_motion-strip.jpg"
  [ -n "$ONLY" ] && ! echo "$v" | grep -qE "$ONLY" && continue
  ffmpeg -loglevel error -y -i "$v" -vf "fps=1/3,scale=384:-1,tile=5x3:padding=4:color=gray" -frames:v 1 -q:v 4 "$out" && echo "strip $out"
done
