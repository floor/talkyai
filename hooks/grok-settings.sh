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
            "command": "sh $HOOK_SH $SEAT grok UserPromptSubmit"
          }
        ]
      }
    ],
    "PreToolUse": [
      {
        "matcher": "",
        "hooks": [
          {
            "type": "command",
            "command": "sh $HOOK_SH $SEAT grok PreToolUse"
          }
        ]
      }
    ],
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "sh $HOOK_SH $SEAT grok Stop"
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
            "command": "sh $HOOK_SH $SEAT grok Notification"
          }
        ]
      }
    ]
  }
}
EOF
