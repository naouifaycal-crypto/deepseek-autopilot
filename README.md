# deepseek-autopilot

**A checkpointed autopilot loop for opencode + DeepSeek: keeps working across context compaction, rate limits and restarts.**

Created by **Naoui Fayçal**.

`deepseek-autopilot` is an [opencode](https://opencode.ai) skill plus a small plugin. You give it one verifiable goal; it works in small verified steps, writes every checkpoint to `.autopilot/state.json`, and keeps going until the goal is done, you stop it, or a safety cap is reached.

Works on any project — web, mobile, backend, data, docs — because it follows the project's own stack, tests and lint commands instead of assuming one.

```text
autopilot: all tests in this repo pass
```

> **Version 2.0.0** ports the plugin to the OpenCode V2 plugin API (`@opencode/plugin`, tested on OpenCode 2.6.0). The skill works standalone; the plugin requires OpenCode 2.x (use the v1.0.0 release if you need the old V1 plugin for OpenCode 1.x).

---

## What this actually is (no magic, no lies)

Autopilot is **state on disk + a loop**, not a bigger model.

| Wish | Reality |
| :--- | :--- |
| "Free DeepSeek forever" | There is no unlimited free API. Free routes exist (`opencode/deepseek-v4.1-flash-free`, `unorouter/deepseek-v4-flash:free`, …) and they have rate limits and availability limits. The plugin retries with backoff; it cannot create quota. |
| "Increase the model's token limit" | The context window is fixed by the provider (200k for the free route, 1M for the paid DeepSeek V4.1 Flash route). Nothing can raise it. What this does instead: auto-compaction, small tool output, checkpointing, and resuming after compaction/restart — so a long task survives the limit. |
| "Never stops, ever" | It stops when the goal is verified, at `maxIterations` (default 40), on a real blocker, or when you stop it. A truly unbounded loop would just burn quota and battery. |

What you **do** get: an agent that no longer loses its place when context fills up, when a 429 hits, or when the session is closed and reopened.

---

## Download

- **Skill only (zip):** [`deepseek-autopilot-skill-v2.0.0.zip`](https://github.com/naouifaycal-crypto/deepseek-autopilot/releases/download/v2.0.0/deepseek-autopilot-skill-v2.0.0.zip) — `SKILL.md` only, works standalone (the agent maintains `.autopilot/state.json` itself).
- **Full package (zip):** [`deepseek-autopilot-v2.0.0.zip`](https://github.com/naouifaycal-crypto/deepseek-autopilot/releases/download/v2.0.0/deepseek-autopilot-v2.0.0.zip) — skill + OpenCode V2 plugin + installer + example config.
- **Raw `SKILL.md`:** [`skills/deepseek-autopilot/SKILL.md`](https://raw.githubusercontent.com/naouifaycal-crypto/deepseek-autopilot/main/skills/deepseek-autopilot/SKILL.md)
- All releases: <https://github.com/naouifaycal-crypto/deepseek-autopilot/releases>

---

## Install

1. Clone this repo next to (or inside) your project:

```bash
git clone https://github.com/naouifaycal-crypto/deepseek-autopilot
```

2. Install the skill and plugin (copy into the project):

```bash
sh deepseek-autopilot/install.sh
```

   This copies the skill to `.opencode/skills/deepseek-autopilot/SKILL.md` and the plugin to `.opencode/plugins/autopilot.ts` (OpenCode V2 discovery paths). Or globally for every project:

```bash
sh deepseek-autopilot/install.sh global
```

3. Add the model and context settings to your `opencode.json` (see [`opencode.example.jsonc`](./opencode.example.jsonc)):

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "model": "opencode/deepseek-v4.1-flash-free",
  "compaction": { "auto": true, "tail_turns": 15 },
  "tool_output": { "max_lines": 200, "max_bytes": 8192 }
}
```

   Or, without copying files, reference the repo directly from `opencode.json` (OpenCode 2.x: local plugin paths point to a directory containing `index.ts`):

```jsonc
{
  "skills": ["./deepseek-autopilot/skills"],
  "plugins": ["./deepseek-autopilot/plugin/autopilot"]
}
```

4. **Restart opencode** (config is loaded at startup).

No API key is needed for `opencode/deepseek-v4.1-flash-free`. For the official API route, set `DEEPSEEK_API_KEY` and use `"model": "deepseek/deepseek-chat"`.

---

## Usage

Start a run in plain language:

```text
autopilot: make `pytest -q` pass and keep going until it does
```

The skill turns that into a verifiable goal and calls:

```text
autopilot_start({ goal: "All tests in this repository pass", maxIterations: 40 })
```

From then on the plugin's tools drive the loop:

| Tool | Purpose |
| :--- | :--- |
| `autopilot_start` | Create `.autopilot/state.json`, bind the goal to this session. |
| `autopilot_checkpoint` | Save `done` / `next` / `note` after each verified step. |
| `autopilot_stop` | Finish (`done`) or pause for the user (`fail: true`). |
| `autopilot_status` | Read the current state. |

You can also just say "continue the autopilot goal" in a new session: the state file is the source of truth.

### What the plugin adds on top of the skill

- **Auto-continue on idle** — the OpenCode V2 `experimental.idle` hook runs just before the session goes idle. When the goal is still active (and no work owned by this session is still running in the background), the plugin injects a synthetic `AUTOPILOT CONTINUE` message from the saved checkpoint without waiting for the user. The loop is capped by `maxIterations`.
- **Retry on failure** — the `retry` hook asks OpenCode to retry active-session provider failures with exponential backoff (3s → 60s cap) for 408/409/425/429/5xx and retryable error types, up to attempt 8. If an execution still fails terminally, the plugin listens to `session.execution.failed` and schedules a continue prompt from the saved state after backoff; output-truncation and context-overflow errors get dedicated continue messages.
- **Compaction-aware** — the `compaction` hook appends the current goal, iteration and next step to the compaction request's system instructions so the summary keeps the loop context.
- **Log** — `.autopilot/autopilot.log` records starts, continues, retries and stops.

Without the plugin the skill still works: the agent maintains `.autopilot/state.json` with the file tools and continues inside the same turn.

---

## How the loop works

```text
read .autopilot/state.json
  -> pick one next step
  -> do it, verify with a real command/test
  -> checkpoint (done / next / note)
  -> repeat until goal verified, blocker, or maxIterations
```

Rules the skill enforces to make tokens last:

- Never restart finished work; the state file is the source of truth.
- Search with `grep`/`glob` before reading; read with `offset`/`limit`; never dump whole files.
- Keep command output small (`| tail`, `--stat`, `-q`); ask for verbose logs only when debugging.
- One unit of progress per turn — big monolithic turns get truncated.
- Checkpoint before any large output so compaction can never lose progress.
- After compaction or restart, re-read the state file before doing anything.

---

## Safety

- The plugin does **not** approve permissions for you. Normal edit/bash permission prompts still apply; the continue prompt cannot bypass them.
- Nothing is committed or pushed unless you ask.
- `maxIterations` is a hard cap; hitting it pauses and writes a summary instead of looping forever.
- Deleting `.autopilot/` cleanly resets autopilot for that project (it is in `.gitignore`).

---

## Repository layout

```text
deepseek-autopilot/
├── skills/deepseek-autopilot/SKILL.md   # the skill (works standalone)
├── plugin/autopilot/index.ts            # OpenCode V2 plugin (auto-continue, retry, state tools)
├── opencode.example.jsonc               # model + context configuration example
├── install.sh                           # copy skill + plugin into .opencode/
├── LICENSE                              # MIT
└── README.md
```

---

## License

MIT — see [LICENSE](./LICENSE).

Made by **Naoui Fayçal**.
