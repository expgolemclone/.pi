import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type ExtensionAPI, type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const completed = "task-completed";
const tool = "complete_task";

// One file per window, only while there is unfinished work. A forced exit
// leaves the last heartbeat; a graceful quit gives us an exact end time.
function track(ctx: ExtensionContext, path: string) {
  const directory = join(getAgentDir(), "restore-pi-sessions");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const base = join(directory, randomUUID());
  const file = base + ".json";
  writeFileSync(file, JSON.stringify({ path, id: ctx.sessionManager.getSessionId(), since: Date.now() }), { mode: 0o600 });

  function touch() {
    const now = new Date();
    utimesSync(file, now, now);
  }
  const timer = setInterval(() => {
    try {
      touch();
    } catch (error) {
      clearInterval(timer);
      ctx.ui.notify(`Pi restore tracking failed: ${error}`, "error");
    }
  }, 5000).unref();

  return (quit: boolean) => {
    clearInterval(timer);
    if (quit) {
      // Terminal closure during shutdown can also be reported as "quit".
      touch();
      renameSync(file, base + ".closed.json");
    } else {
      rmSync(file, { force: true });
    }
  };
}

export default function (pi: ExtensionAPI) {
  if (process.platform !== "win32" && process.platform !== "linux") return;
  pi.on("session_start", (_event, ctx) => {
    const path = ctx.sessionManager.getSessionFile();
    if (ctx.mode !== "tui" || !path) return;

    let stop: ReturnType<typeof track> | undefined;
    let answered = false;

    function clear(quit = false) {
      const end = stop;
      stop = undefined;
      answered = false;
      end?.(quit);
    }

    const sync = () => {
      const last = ctx.sessionManager.getBranch().findLast(entry =>
        (entry.type === "message" && entry.message.role === "user") ||
        (entry.type === "custom" && entry.customType === completed));
      if (last?.type === "message") stop ??= track(ctx, path);
      else clear();
    };

    pi.registerTool({
      name: tool, label: "Complete task", exposure: "model-only", parameters: Type.Object({}),
      description: "Call alone before the final answer only when all requests are resolved. " +
        "Do not call while waiting for do, user input, permission or verification.",
      async execute() {
        return { content: [{ type: "text", text: "Send the final answer now." }], details: undefined };
      },
    });

    pi.on("session_tree", sync);
    pi.on("message_start", ({ message }) => {
      if (message.role !== "user") return;
      answered = false;
      stop ??= track(ctx, path);
    });
    pi.on("agent_end", ({ messages }) => {
      // A subsequent tool batch, steering message or failed final answer
      // invalidates the declaration. A retry can still follow agent_end.
      const [call, result, reply] = messages.slice(-3);
      answered = call?.role === "assistant" && result?.role === "toolResult" &&
        result.toolName === tool && !result.isError && reply?.role === "assistant" &&
        reply.stopReason === "stop" && reply.content.some(part => part.type === "text" && part.text.trim());
    });
    pi.on("agent_settled", ({ aborted }) => {
      if (!stop || !answered || aborted || ctx.hasPendingMessages()) {
        answered = false;
        return;
      }
      pi.appendEntry(completed);
      clear();
    });
    pi.on("session_shutdown", ({ reason }) => clear(reason === "quit"));
    sync();
  });
}
