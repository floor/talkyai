#!/bin/sh
SEAT="$1"
if [ -z "$SEAT" ]; then
  echo "Usage: sh $0 <seat>" >&2
  exit 1
fi

HOOK_SH="$(cd "$(dirname "$0")" && pwd)/talky-hook.sh"

cat <<EOF
{
  "hooks": {
    "UserPromptSubmit": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "sh $HOOK_SH $SEAT claude UserPromptSubmit"
          }
        ]
      }
    ],
    "PostToolUse": [
      {
        "matcher": "",
        "hooks": [
          {
            "type": "command",
            "command": "sh $HOOK_SH $SEAT claude PostToolUse"
          }
        ]
      }
    ],
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "sh $HOOK_SH $SEAT claude Stop"
          }
        ]
      }
    ],
    "SessionStart": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "sh $HOOK_SH $SEAT claude SessionStart"
          }
        ]
      }
    ],
    "Notification": [
      {
        "matcher": "permission_prompt",
        "hooks": [
          {
            "type": "command",
            "command": "sh $HOOK_SH $SEAT claude Notification"
          }
        ]
      }
    ]
  }
}
EOF
