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
    "BeforeAgent": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "sh $HOOK_SH $SEAT gemini BeforeAgent"
          }
        ]
      }
    ],
    "AfterTool": [
      {
        "matcher": "",
        "hooks": [
          {
            "type": "command",
            "command": "sh $HOOK_SH $SEAT gemini AfterTool"
          }
        ]
      }
    ],
    "AfterAgent": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "sh $HOOK_SH $SEAT gemini AfterAgent"
          }
        ]
      }
    ],
    "Notification": [
      {
        "matcher": "",
        "hooks": [
          {
            "type": "command",
            "command": "sh $HOOK_SH $SEAT gemini Notification"
          }
        ]
      }
    ]
  }
}
EOF
