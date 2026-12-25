// deepseek-autopilot — created by Naoui Fayçal — MIT License
// OpenCode V2 plugin (@opencode/plugin). For OpenCode 2.x.
import { Plugin } from "@opencode/plugin"
import fs from "node:fs"
import path from "node:path"

const STATE_DIR = ".autopilot"
const STATE_FILE = "state.json"
const DEFAULT_MAX_ITERATIONS = 40
const MAX_NOTE_CHARS = 400
const MAX_NOTES = 12

type AutopilotStatus = "idle" | "active" | "paused" | "done"

type AutopilotState = {
  goal: string
  status: AutopilotStatus
  iteration: number
  maxIterations: number
  sessionID?: string
  nextStep?: string
  notes: string[]
  updatedAt: number
}

type StructuredError = {
  type?: string
  message?: string
  status?: number
  retryAfterMs?: number
}

type ErrorKind = "retry" | "output" | "context"

function statePath(dir: string) {
  return path.join(dir, STATE_DIR, STATE_FILE)
}

function readState(dir: string): AutopilotState | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath(dir), "utf8"))
    if (!parsed || typeof parsed !== "object" || typeof parsed.goal !== "string") return null
    return {
      goal: parsed.goal,
      status: parsed.status ?? "idle",
      iteration: Number(parsed.iteration ?? 0),
      maxIterations: Number(parsed.maxIterations ?? DEFAULT_MAX_ITERATIONS),
      sessionID: parsed.sessionID,
      nextStep: parsed.nextStep,
      notes: Array.isArray(parsed.notes) ? parsed.notes : [],
      updatedAt: Number(parsed.updatedAt ?? 0),
    }
  } catch {
    return null
  }
}

function writeState(dir: string, state: AutopilotState) {
  state.updatedAt = Date.now()
  fs.mkdirSync(path.join(dir, STATE_DIR), { recursive: true })
  fs.writeFileSync(statePath(dir), JSON.stringify(state, null, 2) + "\n", "utf8")
}

function trimNote(note: string) {
  const clean = note.replace(/\s+/g, " ").trim()
  return clean.length > MAX_NOTE_CHARS ? clean.slice(0, MAX_NOTE_CHARS) + "…" : clean
}

function pushNote(state: AutopilotState, note: string) {
  state.notes.push(trimNote(note))
  state.notes = state.notes.slice(-MAX_NOTES)
}

function classifyError(error: StructuredError | undefined): ErrorKind | null {
  if (!error) return null
  const type = String(error.type ?? "").toLowerCase()
  const message = String(error.message ?? "").toLowerCase()
  const haystack = `${type} ${message}`
  const status = Number(error.status ?? 0)

  if (/context.{0,20}(overflow|length|limit|window)|overflow.{0,20}context|prompt is too long|too many tokens/.test(haystack)) {
    return "context"
  }
  if (/output.{0,20}(length|limit|token)|max.?tokens|response.{0,20}(length|truncat)|finish.{0,10}length/.test(haystack)) {
    return "output"
  }
  if (status === 408 || status === 409 || status === 425 || status === 429 || status >= 500) return "retry"
  if (Number.isFinite(Number(error.retryAfterMs)) && Number(error.retryAfterMs) > 0) return "retry"
  if (
    /rate.?limit|too many requests|overloaded|timed? ?out|temporarily unavailable|service unavailable|internal server error|bad gateway|gateway timeout|connection reset|fetch failed|econnreset|socket hang up/.test(
      haystack,
    )
  ) {
    return "retry"
  }
  return null
}

function retryDelayMs(attempt: number, retryAfterMs?: number) {
  const backoff = 3000 * Math.pow(2, Math.min(Math.max(attempt - 1, 0), 5))
  const asked = Number.isFinite(Number(retryAfterMs)) ? Number(retryAfterMs) : 0
  return Math.min(60000, Math.max(asked, backoff))
}

function continueText(state: AutopilotState, reason: string, iteration: number) {
  const lines = [
    `AUTOPILOT CONTINUE (iteration ${iteration}/${state.maxIterations}) — ${reason}.`,
    `Goal: ${state.goal}`,
    state.nextStep
      ? `Next step from the last checkpoint: ${state.nextStep}`
      : `No next step recorded. Read ${STATE_DIR}/${STATE_FILE} and pick the next unfinished step.`,
    `Rules: read ${STATE_DIR}/${STATE_FILE} first and continue from the checkpoint; never restart work that is already done. Keep tool output small, make one verified unit of progress, then call autopilot_checkpoint. Call autopilot_stop when the goal is fully done and verified.`,
  ]
  return lines.join("\n")
}

function compactionContext(state: AutopilotState) {
  return `Autopilot state lives in ${STATE_DIR}/${STATE_FILE}. goal="${state.goal}"; status=${state.status}; iteration=${state.iteration}/${state.maxIterations}; nextStep=${state.nextStep ?? "none"}. Preserve the goal, the next step, and the instruction to keep checkpointing after compaction.`
}

export default Plugin.define({
  id: "deepseek-autopilot",

  async setup(ctx) {
    const stateDir = ctx.location.directory
    const timers = new Map<string, ReturnType<typeof setTimeout>>()
    const errorAttempts = new Map<string, number>()
    const controller = new AbortController()

    const log = (message: string) => {
      try {
        fs.mkdirSync(path.join(stateDir, STATE_DIR), { recursive: true })
        fs.appendFileSync(
          path.join(stateDir, STATE_DIR, "autopilot.log"),
          `[${new Date().toISOString()}] ${message}\n`,
          "utf8",
        )
      } catch {}
    }

    const scheduleContinue = (sessionID: string, delayMs: number, reason: string) => {
      if (timers.has(sessionID)) return
      const timer = setTimeout(() => {
        timers.delete(sessionID)
        void (async () => {
          const state = readState(stateDir)
          if (!state || state.status !== "active" || state.sessionID !== sessionID) return
          if (state.iteration >= state.maxIterations) {
            state.status = "paused"
            pushNote(state, `paused: maxIterations (${state.maxIterations}) reached`)
            writeState(stateDir, state)
            log(`paused session ${sessionID}: maxIterations reached`)
            return
          }
          state.iteration += 1
          writeState(stateDir, state)
          const text = continueText(state, reason, state.iteration)
          log(`continue #${state.iteration}/${state.maxIterations} for ${sessionID}: ${reason}`)
          try {
            await ctx.session.prompt({ sessionID, text })
          } catch (err) {
            log(`prompt failed for ${sessionID}: ${String(err)}`)
          }
        })()
      }, delayMs)
      timers.set(sessionID, timer)
    }

    const continueOnIdle = async (sessionID: string) => {
      const pending = timers.get(sessionID)
      if (pending) {
        clearTimeout(pending)
        timers.delete(sessionID)
      }
      const state = readState(stateDir)
      if (!state || state.status !== "active" || state.sessionID !== sessionID) return
      errorAttempts.delete(sessionID)
      if (state.iteration >= state.maxIterations) {
        state.status = "paused"
        pushNote(state, `paused: maxIterations (${state.maxIterations}) reached`)
        writeState(stateDir, state)
        log(`paused session ${sessionID}: maxIterations reached`)
        return
      }
      state.iteration += 1
      writeState(stateDir, state)
      const reason = "session became idle before the goal was finished"
      const text = continueText(state, reason, state.iteration)
      log(`continue #${state.iteration}/${state.maxIterations} for ${sessionID}: ${reason}`)
      try {
        await ctx.session.synthetic({ sessionID, text, metadata: { source: "deepseek-autopilot" } })
      } catch (err) {
        log(`continue failed for ${sessionID}: ${String(err)}`)
      }
    }

    await ctx.tool.transform((editor) => {
      editor.add({
        name: "autopilot_start",
        description:
          "Start an autonomous autopilot goal for this session. Writes .autopilot/state.json and enables automatic continuation until the goal is done, stopped, or hits maxIterations.",
        input: {
          type: "object",
          properties: {
            goal: {
              type: "string",
              description: "Concrete, verifiable goal for the agent (what must be true when done).",
            },
            maxIterations: {
              type: "integer",
              minimum: 1,
              maximum: 500,
              description: "Safety cap on auto-continue turns (default 40).",
            },
          },
          required: ["goal"],
          additionalProperties: false,
        },
        async execute(raw, context) {
          const args = raw as { goal: string; maxIterations?: number }
          const goal = String(args.goal ?? "").trim()
          if (goal.length < 8) {
            return { content: "autopilot_start: goal is too short; describe a concrete, verifiable goal." }
          }
          const maxIterations =
            typeof args.maxIterations === "number" && Number.isFinite(args.maxIterations)
              ? Math.max(1, Math.min(500, Math.trunc(args.maxIterations)))
              : DEFAULT_MAX_ITERATIONS
          const state: AutopilotState = {
            goal,
            status: "active",
            iteration: 0,
            maxIterations,
            sessionID: context.sessionID,
            notes: [],
            updatedAt: Date.now(),
          }
          writeState(stateDir, state)
          log(`started session ${context.sessionID}: ${goal}`)
          return {
            content: `autopilot started: "${goal}" (maxIterations=${state.maxIterations}). Work in small verified steps and call autopilot_checkpoint after each one.`,
          }
        },
      })

      editor.add({
        name: "autopilot_checkpoint",
        description:
          "Save progress to .autopilot/state.json so work survives context compaction and restarts. Call after every verified unit of work.",
        input: {
          type: "object",
          properties: {
            done: { type: "string", description: "What you just completed and verified." },
            next: { type: "string", description: "The next concrete step to execute." },
            note: { type: "string", description: "Blocker, decision, or context needed after compaction." },
          },
          required: ["done"],
          additionalProperties: false,
        },
        async execute(raw) {
          const args = raw as { done: string; next?: string; note?: string }
          const state = readState(stateDir)
          if (!state) return { content: "autopilot_checkpoint: no autopilot state found. Call autopilot_start first." }
          pushNote(state, `DONE: ${args.done}`)
          if (args.note) pushNote(state, `NOTE: ${args.note}`)
          if (typeof args.next === "string" && args.next.trim()) state.nextStep = trimNote(args.next)
          writeState(stateDir, state)
          return {
            content: `checkpoint saved (iteration ${state.iteration}/${state.maxIterations}). Next: ${
              state.nextStep ?? "choose the next unfinished step"
            }`,
          }
        },
      })

      editor.add({
        name: "autopilot_stop",
        description:
          "Stop the autopilot loop for this project (marks the goal done). Call when the goal is fully achieved and verified, or when a real blocker needs the user.",
        input: {
          type: "object",
          properties: {
            summary: { type: "string", description: "What was achieved, or the blocker that requires the user." },
            fail: {
              type: "boolean",
              description: "Set true if stopping due to a blocker instead of completion.",
            },
          },
          additionalProperties: false,
        },
        async execute(raw) {
          const args = raw as { summary?: string; fail?: boolean }
          const state = readState(stateDir)
          if (!state) return { content: "autopilot_stop: no autopilot state found." }
          state.status = args.fail ? "paused" : "done"
          state.nextStep = undefined
          pushNote(state, `${args.fail ? "BLOCKED" : "STOP"}: ${args.summary ?? state.goal}`)
          writeState(stateDir, state)
          log(`stopped session ${state.sessionID}: ${args.summary ?? state.goal}`)
          return { content: `autopilot ${args.fail ? "paused" : "done"}: ${args.summary ?? state.goal}` }
        },
      })

      editor.add({
        name: "autopilot_status",
        description: "Read the current autopilot goal, status, iteration count and recent notes from .autopilot/state.json.",
        input: {
          type: "object",
          properties: {},
          additionalProperties: false,
        },
        async execute() {
          const state = readState(stateDir)
          if (!state) return { content: "autopilot_status: no autopilot state in this project." }
          return { content: JSON.stringify(state) }
        },
      })
    })

    await ctx.session.hook("compaction", (event) => {
      const state = readState(stateDir)
      if (!state || state.status !== "active") return
      event.system.push({ type: "text", text: compactionContext(state) })
    })

    await ctx.session.hook("experimental.idle", async (event) => {
      if (event.background?.some((item) => item.sessionID === event.sessionID)) return
      await continueOnIdle(event.sessionID)
    })

    await ctx.session.hook("retry", (event) => {
      const state = readState(stateDir)
      if (!state || state.status !== "active" || state.sessionID !== event.sessionID) return
      if (event.attempt > 8) return
      const kind = classifyError(event.error as StructuredError)
      if (!kind || kind === "context") return
      const delay = retryDelayMs(event.attempt, (event.error as StructuredError).retryAfterMs)
      event.decision = { retry: true, delay }
      log(`retry hook: session ${event.sessionID} attempt ${event.attempt} in ${delay}ms (${kind})`)
    })

    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({
          types: ["session.execution.failed", "session.retry.scheduled"],
          signal: controller.signal,
        })) {
          try {
            const data = event.data as { sessionID?: string; error?: StructuredError; attempt?: number }
            const sessionID = data?.sessionID
            if (!sessionID || typeof sessionID !== "string") continue
            const state = readState(stateDir)
            if (!state || state.status !== "active" || state.sessionID !== sessionID) continue

            if (event.type === "session.execution.failed") {
              const kind = classifyError(data.error)
              if (!kind) continue
              const attempt = (errorAttempts.get(sessionID) ?? 0) + 1
              errorAttempts.set(sessionID, attempt)
              const delay = retryDelayMs(attempt, data.error?.retryAfterMs)
              const reason =
                kind === "output"
                  ? "previous output was truncated — continue in smaller chunks"
                  : kind === "context"
                    ? "context overflow — continue after compaction with minimal reads"
                    : `provider error ${data.error?.status ?? data.error?.type ?? "unknown"} — retrying (attempt ${attempt})`
              scheduleContinue(sessionID, delay, reason)
            } else if (event.type === "session.retry.scheduled") {
              log(
                `provider retry scheduled for ${sessionID} (attempt ${data.attempt ?? "?"}): ${data.error?.message ?? data.error?.type ?? "unknown"}`,
              )
            }
          } catch (err) {
            log(`event handling failed: ${String(err)}`)
          }
        }
      } catch (err) {
        if (!controller.signal.aborted) log(`event stream failed: ${String(err)}`)
      }
    })()

    return () => {
      controller.abort()
      for (const timer of timers.values()) clearTimeout(timer)
      timers.clear()
    }
  },
})
