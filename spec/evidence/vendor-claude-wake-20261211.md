# Evidence: Claude vendor idle wake (2026-12-11)

Measured on macOS (arm64) with Claude Code `v2.1.346`.

## DeepSeek V4.1 Flash

Session `claude@proj-deepseek`, model `deepseek-flash` via Claude Code `v2.1.346`,
API Usage Billing. Result: PASS (2/2 consecutive idle wakes).

The session joined automatically through the `SessionStart` hook
(`wake=listener`, `groups=[@proj-deepseek]`).

Wake 1, message `01a266c0-40c2-7743-bf12-55a638ce86f8`, was sent while the session
was idle at `❯`:

| Stage | Time |
| --- | --- |
| sent | `2026-12-11T20:16:45.251Z` |
| delivered | `2026-12-11T20:16:45.251Z` |
| notified | `2026-12-11T20:16:45.251Z` (x1) |
| read | `2026-12-11T20:16:45.257Z` (6 ms) |

The session woke through `Stop hook feedback` (`asyncRewake`), thought 3s,
replied `WAKE_DEEPSEEK_OK`, and `Stop` re-armed `wake=listener`.

Wake 2, message `01a266c1-338f-7567-9a13-ee9ea3407679`, was sent while the session
was idle at `❯` after that re-arm:

| Stage | Time |
| --- | --- |
| sent | `2026-12-11T20:17:47.408Z` |
| delivered | `2026-12-11T20:17:47.408Z` |
| notified | `2026-12-11T20:17:47.409Z` (x1) |
| read | `2026-12-11T20:17:47.415Z` (7 ms) |

The session woke through `Stop hook feedback`, replied `WAKE_DEEPSEEK_OK_2` (1s),
and `Stop` re-armed `wake=listener`.

## GLM 5.3

Session `claude@proj-glm-a`, model `glm-5.3` via Claude Code `v2.1.346`. Result: PARTIAL — hook wake PASS, model completion BLOCKED by provider routing.

The session joined automatically through the `SessionStart` hook
(`wake=listener`, `groups=[@proj-glm-a]`).

Wake 1, message `01a266c0-40a5-7d9d-a412-da0da20cc36e`, was sent while the session
was idle at `❯`:

| Stage | Time |
| --- | --- |
| sent | `2026-12-11T20:16:45.225Z` |
| delivered | `2026-12-11T20:16:45.225Z` |
| notified | `2026-12-11T20:16:45.226Z` (x1) |
| read | `2026-12-11T20:16:45.232Z` (7 ms) |

The session woke through `Stop hook feedback` (`asyncRewake`), so the TalkyAI
hook path works. The seat header showed `glm-5.3 · Claude Ultra`, not the GLM
vendor endpoint, and Claude Code reported `There's an issue with the selected
model (glm-5.3). It may not exist or you may not have access to it.` The model
turn did not complete, and `Stop` did not re-arm `wake=listener`.

### Re-check (vendor endpoint, pre-reset)

Session `claude@proj-glm-b`, header `glm-5.3 · API Usage Billing`, real GLM vendor
endpoint (`https://api.z.ai/api/anthropic`). Result:
`wake proven, reply blocked by vendor quota (reset 2026-12-13)`.

The session joined automatically through the `SessionStart` hook
(`wake=listener`, `groups=[@proj-glm-b]`) at `2026-12-11T20:22:07.216Z`.

Wake 1, message `01a266c5-9c88-7001-a97b-748fba2c4f8f`, was sent while the session
was idle at `❯`:

| Stage | Time |
| --- | --- |
| sent | `2026-12-11T20:22:36.425Z` |
| delivered | `2026-12-11T20:22:36.425Z` |
| notified | `2026-12-11T20:22:36.425Z` (x1) |
| read | `2026-12-11T20:22:36.430Z` (5 ms) |

The session woke through `Stop hook feedback` (`asyncRewake`) and dispatched the
turn to the GLM vendor API. The API returned `429 [1310][Weekly/Monthly Limit
Exhausted. Your limit will reset at 2026-12-13 16:...]`. The model turn did not
complete, and `Stop` did not re-arm `wake=listener`. Both stay blocked until the
GLM quota resets on `2026-12-13`.

### Post-reset re-check (`proj-glm`, 2026-12-15)

Measured on macOS (arm64) with Claude Code `v2.1.346`, `glm-5.3` against the
Anthropic-compatible GLM vendor endpoint (`https://api.z.ai/api/anthropic`),
isolated `$TMPDIR` hub and project-scoped `.claude/settings.local.json`
(`--settings ... --setting-sources local`; zero `~/.claude` or `~/.talkyai`
touched). Result: **PASS (2/2 consecutive idle wakes + live model completion +
real TalkyAI reply sent back + `idle (hook) wake=listener` re-arm)**.

The session joined automatically as `claude@proj-glm` through `SessionStart`
(`wake=listener`, `groups=[@proj-glm]`) at `2026-12-15T05:14:50.008Z`.

Wake 1, message `01a2781f-f862-73cb-9bce-22cfac733d01`, sent from `probe@glm-check`:

| Stage | Time |
| --- | --- |
| sent | `2026-12-15T05:14:50.854Z` |
| delivered | `2026-12-15T05:14:50.854Z` (+0 ms) |
| notified | `2026-12-15T05:14:50.855Z` (x1, +1 ms) |
| read | `2026-12-15T05:14:50.860Z` (+6 ms) |

The session completed its turn cleanly and `Stop` re-armed `idle (hook)` +
`wake=listener` at `2026-12-15T05:15:04.751Z`.

Wake 2, message `01a27822-4606-702f-9636-03259b4a12dd`, sent while `claude@proj-glm`
was `idle (hook)` with `wake=listener`, asking GLM 5.3 to reply via `talky send`:

| Stage | Time |
| --- | --- |
| sent | `2026-12-15T05:17:21.799Z` |
| delivered | `2026-12-15T05:17:21.799Z` (+0 ms) |
| notified | `2026-12-15T05:17:21.800Z` (x1, +1 ms) |
| read | `2026-12-15T05:17:21.805Z` (+6 ms) |

`glm-5.3` woke via `asyncRewake`, executed `talky send probe@glm-check "GLM_WAKE2_REPLY_20261215"`
at `2026-12-15T05:17:36.457Z` (reply `01a27822-7f48-7efc-a150-68e1a8eaa267`,
`delivered=05:17:36.457Z`, `read=05:17:49.982Z`), and `Stop` re-armed
`idle (hook)` + `wake=listener` at `2026-12-15T05:17:41.739Z`.

## Kimi (`k3-256k`, 2026-12-13)

Measured on macOS (arm64) with Claude Code `v2.1.346`, session `claude@proj-kimi` (`k3-256k` via vendor API). Result: **PASS (2/2 consecutive idle wakes + mid-turn `Stop` hook delivery + `idle (hook)` presence)**.

The session joined automatically through `SessionStart` (`wake=listener`, `groups=[@proj-kimi]`).

Wake 1, message `01a26eef-24c2-7f04-a4dd-46e88c821605`, was sent while the session was idle at `❯`:

| Stage | Time |
| --- | --- |
| sent | `2026-12-13T10:24:56.003Z` |
| delivered | `2026-12-13T10:24:56.003Z` |
| notified | `2026-12-13T10:24:56.005Z` (x1, +2 ms) |
| read | `2026-12-13T10:24:56.011Z` (+8 ms) |

The session woke through `asyncRewake`, entered `working (hook)` at `10:24:56.099Z`, completed its model turn (also consuming mid-turn message `01a26ef0-2bfd-7f70-8f2c-17c62e36a230` via `Stop` hook, `read=10:27:05.074Z`), and `Stop` re-armed `wake=listener` with `idle (hook)` presence at `10:27:08.685Z`.

Wake 2, message `01a26ef1-95b2-7464-8bdf-7074dad406d4`, was sent while the session was `idle (hook)` with `wake=listener` after that re-arm:

| Stage | Time |
| --- | --- |
| sent | `2026-12-13T10:27:35.986Z` |
| delivered | `2026-12-13T10:27:35.986Z` |
| notified | `2026-12-13T10:27:35.987Z` (x1, +1 ms) |
| read | `2026-12-13T10:27:35.993Z` (+7 ms) |

The session woke through `asyncRewake`, completed its model turn in 4.4 s, and `Stop` re-armed `wake=listener` with `idle (hook)` presence at `10:27:40.369Z`. The temporary session and `probe@talkyai-wake` sender were removed afterward.

## Presence

On an older shared hub predating the `cli=auto` hook fix, initial runs stayed `unknown (none)`; isolated runs and the subsequent Kimi and GLM re-checks against the current hub proved `idle (hook)` presence.

## Cleanup

The temporary sender `probe@talkyai-wake` left immediately after each check.
No `~/.claude` files were touched.
