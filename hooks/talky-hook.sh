#!/bin/sh
SEAT="$1"
CLI="$2"
EVENT="$3"

if [ -z "$SEAT" ] || [ -z "$CLI" ] || [ -z "$EVENT" ]; then
  exit 0
fi

HOME_DIR="${TALKING_HOME:-$HOME/.talking}"
PRES_DIR="$HOME_DIR/presence"
READY_DIR="$HOME_DIR/ready"

case "$EVENT" in
  UserPromptSubmit|PostToolUse|BeforeAgent|AfterTool|PreToolUse|PreInvocation|PostInvocation)
    STATE="working"
    ;;
  Stop|SessionStart|AfterAgent)
    STATE="idle"
    ;;
  Notification)
    STATE="blocked"
    ;;
  *)
    STATE=""
    ;;
esac

if [ -n "$STATE" ]; then
  [ -d "$PRES_DIR" ] || mkdir -p "$PRES_DIR" 2>/dev/null || exit 0
  TMP_FILE="$PRES_DIR/.tmp-${SEAT}.$$"
  TARGET_FILE="$PRES_DIR/${SEAT}.json"
  printf '{"seat":"%s","state":"%s","event":"%s"}\n' \
    "$SEAT" "$STATE" "$EVENT" > "$TMP_FILE" 2>/dev/null || exit 0
  mv "$TMP_FILE" "$TARGET_FILE" 2>/dev/null || exit 0
fi

case "$EVENT" in
  UserPromptSubmit|PostToolUse|Stop|BeforeAgent|AfterTool|AfterAgent|PreInvocation|PostInvocation)
    if [ -d "$READY_DIR/$SEAT" ]; then
      PRINTING_DIR="$READY_DIR/${SEAT}.printing.$$"
      TAKEN_DIR="$READY_DIR/${SEAT}.taken.$$"
      if mv "$READY_DIR/$SEAT" "$PRINTING_DIR" 2>/dev/null; then
        if [ -f "$PRINTING_DIR/${EVENT}.json" ]; then
          while IFS= read -r line || [ -n "$line" ]; do
            printf '%s\n' "$line"
          done < "$PRINTING_DIR/${EVENT}.json"
        fi
        mv "$PRINTING_DIR" "$TAKEN_DIR" 2>/dev/null || true
      fi
    fi
    ;;
esac

exit 0
