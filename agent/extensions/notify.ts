import { Buffer } from "node:buffer";
import { fileURLToPath } from "node:url";
import { type ExtensionAPI, type ExtensionContext, initTheme } from "@earendil-works/pi-coding-agent";
import { isKeyRelease, StdinBuffer, type TerminalColors, type TUI } from "@earendil-works/pi-tui";

const sound = fileURLToPath(new URL("../sounds/ready.wav", import.meta.url));
const widget = "ready-window";
const readyColor = "#ffffff";

type ReadyState = {
  stopListening: () => void;
  restore?: () => void;
};

function terminalColor(color: { r: number; g: number; b: number }) {
  return `#${[color.r, color.g, color.b].map((value) => value.toString(16).padStart(2, "0")).join("")}`;
}

function showTheme(tui: TUI, name: "light" | "system") {
  // A temporary redraw, not a change to the user's theme or auto-sync setting.
  initTheme(name);
  tui.invalidate();
  tui.requestRender();
}

function powerShellCommand(script: string, timeout: number) {
  // Restricted permits direct commands, not .ps1 files. Do not change policy.
  return {
    command: "mise.exe",
    args: ["exec", "--", "pwsh", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
    options: { timeout },
  };
}

export function soundCommand(soundPath = sound) {
  return powerShellCommand(`
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$SoundPath = '${soundPath.replace(/'/g, "''")}'
$player = [System.Media.SoundPlayer]::new($SoundPath)
try {
    # Missing/invalid WAVs must fail, never play a system beep.
    $player.Load()
    $player.PlaySync()
} finally {
    $player.Dispose()
}
`, 10000);
}

function watchInput(ctx: ExtensionContext, tui: TUI, acknowledge: () => void) {
  const onInput = (data: string): undefined => {
    // Ignore terminal replies, focus, key releases and passive mouse motion.
    if (!data || isKeyRelease(data) || /^\x1b[\]P_^X]/.test(data) ||
      /^\x1b\[(?:[IO]|[?>][\d;]*[cnu]|(?:\d+;)+\d+[Rt])$/.test(data)) return;
    const mouse = /^\x1b\[<(\d+);\d+;\d+([Mm])$/.exec(data);
    if (mouse && (mouse[2] === "m" || (Number(mouse[1]) & 32))) return;
    acknowledge();
  };
  if (tui.mode !== "fullscreen") return ctx.ui.onTerminalInput(onInput);

  // Fullscreen consumes viewport keys and wheel events before UI listeners.
  // Observe complete sequences only while ready; never write back to stdin.
  const input = new StdinBuffer();
  input.on("data", onInput);
  input.on("paste", acknowledge);
  const observe = (data: Buffer | string) => input.process(data);
  process.stdin.on("data", observe);
  return () => {
    process.stdin.off("data", observe);
    // A paste can still be followed by a buffered key in the same chunk.
    input.removeAllListeners();
    input.destroy();
  };
}

export default function (pi: ExtensionAPI) {
  let ready: ReadyState | undefined;
  let playback: AbortController | undefined;
  let minimizeOnStart = false;
  let minimized = false;
  let promptOpen = false;

  function minimize() {
    if (promptOpen) return;
    process.stdout.write("\x1b[2t");
    minimized = true;
  }

  function restoreWindow() {
    process.stdout.write("\x1b[1t");
    minimized = false;
  }

  function clearReady() {
    const state = ready;
    ready = undefined;
    state?.stopListening();
    state?.restore?.();
  }

  async function playSound(ctx: ExtensionContext) {
    playback?.abort();
    const controller = new AbortController();
    playback = controller;
    try {
      const { command, args, options } = soundCommand();
      const result = await pi.exec(command, args, { ...options, signal: controller.signal });
      if (result.code !== 0 || result.killed) {
        throw new Error(`Pi sound failed (${result.code}, killed=${result.killed}): ${result.stderr}`);
      }
    } catch (error) {
      if (!controller.signal.aborted) ctx.ui.notify(String(error), "error");
    } finally {
      if (playback === controller) playback = undefined;
    }
  }

  function markReady(ctx: ExtensionContext, tui: TUI) {
    const state: ReadyState = { stopListening: watchInput(ctx, tui, clearReady) };
    ready = state;
    const applyColors = ({ foreground, background }: TerminalColors) => {
      // A timeout may be followed by a late reply, even after the next turn.
      if (ready !== state || state.restore || !foreground || !background) return;
      const switchTheme = ctx.ui.theme.appearance === "dark";
      if (switchTheme && ctx.ui.theme.name !== "system") {
        clearReady();
        ctx.ui.notify("White completion background requires Pi's system or a light theme", "warning");
        return;
      }
      state.restore = () => {
        process.stdout.write(`\x1b]10;${terminalColor(foreground)}\x07\x1b]11;${terminalColor(background)}\x07`);
        if (switchTheme && ctx.ui.theme.name === "light") showTheme(tui, "system");
      };
      process.stdout.write(`\x1b]10;#000000\x07\x1b]11;${readyColor}\x07`);
      if (switchTheme) showTheme(tui, "light");
    };
    void tui.queryTerminalColors({ timeoutMs: 1000, onLateReply: applyColors }).then(applyColors).catch(error => {
      if (ready !== state) return;
      clearReady();
      ctx.ui.notify(String(error), "error");
    });
  }

  pi.on("input", (event, ctx) => {
    const interactive = ctx.mode === "tui" && process.platform === "win32" && !!process.env.WT_SESSION &&
      event.source === "interactive";
    if (interactive) clearReady();
    // An idle input can be handled locally or fail authentication without ever settling.
    if (!event.streamingBehavior) minimizeOnStart = interactive;
    else if (interactive && ctx.signal) minimize();
  });

  pi.on("before_agent_start", (event) => {
    // Custom messages bypass input, including after a rejected prompt.
    if (event.messageType === "custom") minimizeOnStart = false;
  });

  pi.on("agent_start", () => {
    playback?.abort();
    clearReady();
    if (minimizeOnStart) minimize();
    minimizeOnStart = false;
  });

  pi.on("ui_prompt_start", () => {
    promptOpen = true;
    if (minimized) restoreWindow();
  });

  pi.on("ui_prompt_end", () => {
    promptOpen = false;
  });

  pi.on("agent_settled", (_event, ctx) => {
    if (ctx.mode !== "tui" || process.platform !== "win32") return;

    void playSound(ctx);
    if (!process.env.WT_SESSION) return;
    clearReady();
    restoreWindow();
    ctx.ui.setWidget(widget, tui => {
      markReady(ctx, tui);
      return { render: () => [], invalidate: () => {} };
    });
    ctx.ui.setWidget(widget, undefined);
  });

  pi.on("session_shutdown", () => {
    promptOpen = false;
    minimizeOnStart = false;
    playback?.abort();
    clearReady();
    if (minimized) restoreWindow();
  });
}
