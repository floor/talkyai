# Dry-Run Install Diff (`~/.claude/settings.json`, 2026-12-10)

One-command install update when ready:

```sh
talky install claude --replace
```

Output of `talky install claude --dry-run` (talky entries only; nothing else from `~/.claude/settings.json` printed or modified):

```text
Dry run for claude (~/.claude/settings.json):
Before (talky entries only):
{
  "SessionStart": [
    {
      "hooks": [
        {
          "type": "command",
          "command": "bun \"~/talkyai/src/cli.ts\" join --hook --cli claude"
        },
        {
          "type": "command",
          "command": "bun \"~/talkyai/src/cli.ts\" wait --mode listener --timeout 3600 && exit 2",
          "asyncRewake": true
        }
      ]
    }
  ],
  "UserPromptSubmit": [
    {
      "hooks": [
        {
          "type": "command",
          "command": "sh \"~/talkyai/hooks/talky-hook.sh\" \"\" claude UserPromptSubmit"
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
          "command": "sh \"~/talkyai/hooks/talky-hook.sh\" \"\" claude PostToolUse"
        }
      ]
    }
  ],
  "Stop": [
    {
      "hooks": [
        {
          "type": "command",
          "command": "sh \"~/talkyai/hooks/talky-hook.sh\" \"\" claude Stop"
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
          "command": "sh \"~/talkyai/hooks/talky-hook.sh\" \"\" claude Notification"
        }
      ]
    }
  ],
  "SessionEnd": [
    {
      "hooks": [
        {
          "type": "command",
          "command": "sh \"~/talkyai/hooks/talky-hook.sh\" \"\" claude SessionEnd"
        }
      ]
    }
  ]
}
After (talky entries only):
{
  "SessionStart": [
    {
      "hooks": [
        {
          "type": "command",
          "command": "SEAT=$(bun \"~/talkyai/src/cli.ts\" join --hook --cli auto | awk '{print $1}') && [ -n \"$SEAT\" ] && bun \"~/talkyai/src/cli.ts\" wait --mode listener --as \"$SEAT\" --async-rewake --timeout 3600",
          "asyncRewake": true
        }
      ]
    }
  ],
  "UserPromptSubmit": [
    {
      "hooks": [
        {
          "type": "command",
          "command": "sh \"~/talkyai/hooks/talky-hook.sh\" \"\" auto UserPromptSubmit"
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
          "command": "sh \"~/talkyai/hooks/talky-hook.sh\" \"\" auto PostToolUse"
        }
      ]
    }
  ],
  "Stop": [
    {
      "hooks": [
        {
          "type": "command",
          "command": "sh \"~/talkyai/hooks/talky-hook.sh\" \"\" auto Stop"
        },
        {
          "type": "command",
          "command": "bun \"~/talkyai/src/cli.ts\" wait --mode listener --async-rewake --timeout 3600",
          "asyncRewake": true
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
          "command": "sh \"~/talkyai/hooks/talky-hook.sh\" \"\" auto Notification"
        }
      ]
    }
  ],
  "SessionEnd": [
    {
      "hooks": [
        {
          "type": "command",
          "command": "sh \"~/talkyai/hooks/talky-hook.sh\" \"\" auto SessionEnd"
        }
      ]
    }
  ]
}
```
