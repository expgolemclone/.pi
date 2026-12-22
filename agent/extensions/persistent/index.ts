import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { type ExtensionAPI, type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const state = "codex-persistent";
const clock = "persistent_clock";
const sleep = "persistent_sleep";
const day = 86_400_000;

type Settings = { enabled: boolean | null; deadline?: string };
type Task = { started: number; renewed: number; answered: boolean; fixed?: number };
type Config = { deadline?: string; sleep?: boolean; [model: string]: unknown };
type InputItem = { type?: string; reasoning?: Record<string, unknown> };
type Request = { model: string; input: InputItem[]; reasoning?: Record<string, unknown> };

function duration(label?: string) {
  const match = label?.match(/^([1-9]\d*)(s|m|h)$/);
  if (!match) return;
  const ms = Number(match[1]) * (match[2] === "h" ? 3_600_000 : match[2] === "m" ? 60_000 : 1000);
  if (Number.isFinite(new Date(Date.now() + ms).getTime())) return ms;
}

// Pi replays thinking-level changes after the request-level effort. Keep all other updates intact.
function stripEffort(item: InputItem): InputItem[] {
  if (item.type !== "configuration_update" || item.reasoning?.effort === undefined) return [item];
  const { reasoning, ...update } = item;
  const { effort, ...other } = reasoning;
  if (Object.keys(other).length) return [{ ...update, reasoning: other }];
  return Object.keys(update).some(key => key !== "type" && key !== "id") ? [update] : [];
}

export default function persistent(pi: ExtensionAPI) {
  const marker = join(getAgentDir(), "pi-codex-persistent.enabled");
  const path = join(getAgentDir(), "pi-codex-persistent.json");
  const config: Config = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
  const tools = config.sleep === true ? [clock, sleep] : [clock];
  let settings: Settings = { enabled: null };
  let enabled = false;
  let task: Task | undefined;
  let timer: NodeJS.Timeout | undefined;

  function deadline(current: Task, now = Date.now()) {
    if (current.fixed !== undefined) return current.fixed;
    if (now - current.renewed >= day / 2) current.renewed = now;
    return current.renewed + day;
  }

  function expired(ctx: ExtensionContext) {
    const now = Date.now();
    if (!enabled || !task || now < deadline(task, now)) return false;
    if (!ctx.isIdle() && !ctx.signal?.aborted) {
      ctx.ui.notify("Persistent deadline reached", "warning");
      ctx.abort();
    }
    return true;
  }

  function schedule(ctx: ExtensionContext) {
    clearTimeout(timer);
    if (!enabled || !task) return;
    const limit = duration(settings.deadline ?? config.deadline);
    task.fixed = limit ? task.started + limit : undefined;
    if (!task.fixed || expired(ctx)) return;
    // Long fixed limits can exceed the maximum timeout supported by Node.
    timer = setTimeout(() => schedule(ctx), Math.min(day, task.fixed - Date.now())).unref();
  }

  function sync(ctx: ExtensionContext) {
    enabled = settings.enabled ?? existsSync(marker);
    const active = pi.getActiveTools();
    if (tools.some(name => active.includes(name) !== enabled)) {
      const other = active.filter(name => !tools.includes(name));
      pi.setActiveTools(enabled ? [...other, ...tools] : other);
    }
    ctx.ui.setStatus(state, enabled ? "Persistent ON" : undefined);
    schedule(ctx);
  }

  function start(ctx: ExtensionContext) {
    const now = Date.now();
    task = { started: now, renewed: now, answered: false };
    sync(ctx);
  }

  function finish() {
    clearTimeout(timer);
    task = undefined;
  }

  pi.on("session_start", (_event, ctx) => {
    const id = ctx.sessionManager.getSessionId();
    for (const entry of ctx.sessionManager.getEntries().reverse()) {
      if (entry.type !== "custom" || entry.customType !== state) continue;
      const saved = entry.data as Settings & { sessionId: string };
      if (saved.sessionId !== id) continue;
      settings = { enabled: saved.enabled, deadline: saved.deadline };
      break;
    }
    sync(ctx);
  });

  // A queued follow-up starts a new task. Steering, retries and tool turns do not.
  pi.on("before_agent_start", (_event, ctx) => start(ctx));
  pi.on("message_end", ({ message }) => {
    if (task && message.role === "assistant" && message.stopReason === "stop") task.answered = true;
  });
  pi.on("message_start", ({ message }, ctx) => {
    if (message.role === "user" && task?.answered) start(ctx);
  });
  pi.on("turn_start", (_event, ctx) => { expired(ctx); });
  pi.on("tool_call", (_event, ctx) => {
    if (expired(ctx)) return { block: true, reason: "Persistent deadline reached" };
  });
  pi.on("agent_settled", finish);
  pi.on("session_shutdown", finish);

  pi.registerCommand("persistent", {
    description: "Toggle Persistent, on/off, reset, global on/off, deadline [duration|reset], status",
    async handler(args, ctx) {
      const action = args.trim().toLowerCase().replace(/\s+/g, " ");
      const local = ["", "on", "off", "reset"].includes(action);
      const next = { ...settings };
      if (local) {
        const current = ctx.isIdle() ? settings.enabled ?? existsSync(marker) : enabled;
        next.enabled = action === "reset" ? null : action ? action === "on" : !current;
      } else if (action === "global on") {
        writeFileSync(marker, "", { flag: "a" });
      } else if (action === "global off") {
        rmSync(marker, { force: true });
      } else if (action.startsWith("deadline ")) {
        const value = action.slice("deadline ".length);
        if (value !== "reset" && !duration(value)) return ctx.ui.notify("Use a duration like 30m or reset", "warning");
        next.deadline = value === "reset" ? undefined : value;
      } else if (action !== "status" && action !== "deadline") {
        return ctx.ui.notify("Use /persistent [on|off|reset|status|global on|global off|deadline]", "warning");
      }
      if (next.enabled !== settings.enabled || next.deadline !== settings.deadline) {
        settings = next;
        pi.appendEntry(state, { sessionId: ctx.sessionManager.getSessionId(), ...settings });
      }
      if (local || ctx.isIdle()) sync(ctx);
      else if (action.startsWith("deadline ")) schedule(ctx);
      const global = existsSync(marker);
      const source = settings.enabled === null && enabled === global ? "global default" :
        `${settings.enabled === null ? "this task" : "session"}, global ${global ? "ON" : "OFF"}`;
      const limit = settings.deadline ?? config.deadline ?? "rolling 24h";
      const cutoff = enabled && task ? `, ${new Date(deadline(task)).toISOString()}` : "";
      ctx.ui.notify(`Persistent ${enabled ? "ON" : "OFF"}, ${source}, ${limit}${cutoff}`, "info");
    },
  });

  const readOnly = { readOnlyHint: true, openWorldHint: false, destructiveHint: false };
  pi.registerTool({
    name: clock, label: "Persistent clock", description: "Current UTC time, task deadline and seconds remaining.",
    parameters: Type.Object({}), exposure: "model-only", defaultActive: false, annotations: readOnly,
    async execute() {
      if (!enabled || !task) throw new Error("No active Persistent task");
      const now = Date.now();
      const end = deadline(task, now);
      const details = {
        now: new Date(now).toISOString(),
        deadline: new Date(end).toISOString(),
        remainingSeconds: Math.max(0, Math.ceil((end - now) / 1000)),
      };
      return { content: [{ type: "text", text: JSON.stringify(details) }], details };
    },
  });

  if (config.sleep === true) pi.registerTool({
    name: sleep, label: "Persistent sleep", description: "Interruptible wait in milliseconds.",
    parameters: Type.Object({ duration_ms: Type.Integer({ minimum: 1, maximum: day / 2 }) }),
    exposure: "model-only", defaultActive: false, annotations: readOnly,
    async execute(_id, { duration_ms }, signal, _update, ctx) {
      const start = performance.now();
      while (enabled && !ctx.hasPendingMessages()) {
        const remaining = duration_ms - (performance.now() - start);
        if (remaining <= 0) break;
        await delay(Math.min(500, Math.ceil(remaining)), undefined, { signal });
      }
      const elapsed_ms = Math.round(performance.now() - start);
      const details = { elapsed_ms, interrupted: elapsed_ms < duration_ms };
      return { content: [{ type: "text", text: JSON.stringify(details) }], details };
    },
  });

  pi.on("before_provider_request", ({ payload }, { model }) => {
    if (!enabled || !model || (model.api !== "openai-responses" && model.api !== "openai-codex-responses")) return;
    const effort = config[`${model.provider}/${model.id}`];
    const body = payload as Request;
    if (effort !== "disabled" || body.model !== model.id || !Array.isArray(body.input)) return;
    return { ...body, reasoning: { ...body.reasoning, effort }, input: body.input.flatMap(stripEffort) };
  });
}
