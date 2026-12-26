#!/bin/sh
[ "${TALKY_OFF:-0}" = "1" ] && exit 0
[ -n "${2:-}" ] && [ -n "${3:-}" ] || exit 0
[ -n "${1:-}" ] && export TALKY_SEAT="$1"
dir=${0%/*}; [ "$dir" = "$0" ] && dir=.
if [ "${4:-}" = "--hold" ]; then exec sh "$dir/talky" hook "$3" --cli "$2" --hold; fi
exec sh "$dir/talky" hook "$3" --cli "$2"
