import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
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
  if (process.platform === "linux") return { command: "pw-play", args: [soundPath], options: { timeout: 10000 } };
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

type SwayNode = {
  id: number;
  pid?: number;
  type: string;
  name: string;
  num?: number;
  visible: boolean;
  nodes: SwayNode[];
  floating_nodes: SwayNode[];
};

// WezTerm ignores CSI 1/2 t. Its per-GUI socket identifies the compositor
// client, not necessarily a single window. Never target by focus.
function swayWindow(pi: ExtensionAPI, pid: number) {
  let saved: { id: number; workspace: string; tiled: boolean } | undefined;
  let pending = Promise.resolve();

  async function run(command: string, args: string[]) {
    const result = await pi.exec(command, args, { timeout: 1500 });
    if (result.code !== 0 || result.killed) throw new Error(`${command}: ${result.stderr || result.stdout}`);
    return result.stdout;
  }

  async function windows() {
    const matches: { node: SwayNode; workspace: SwayNode }[] = [];
    function visit(node: SwayNode, workspace?: SwayNode) {
      if (node.type === "workspace") workspace = node;
      if (node.pid === pid && workspace) matches.push({ node, workspace });
      for (const child of [...node.nodes, ...node.floating_nodes]) visit(child, workspace);
    }
    visit(JSON.parse(await run("swaymsg", ["-rt", "get_tree"])));
    return matches;
  }

  async function locate(ctx: ExtensionContext) {
    const candidates = await windows();
    if (saved) return candidates.find(({ node }) => node.id === saved?.id);
    if (candidates.length <= 1) return candidates[0];

    // Ctrl+Shift+N shares a process. Even the titles can be identical.
    // Briefly tag our pane, then keep its Sway ID through the restore.
    const panes: { pane_id: number; title: string }[] = JSON.parse(
      await run("wezterm", ["cli", "--no-auto-start", "list", "--format", "json"]));
    const pane = panes.find(pane => String(pane.pane_id) === process.env.WEZTERM_PANE);
    if (!pane) return;
    const marker = randomUUID();
    ctx.ui.setTitle(marker);
    try {
      for (let i = 0; i < 5; i++) {
        await delay(25);
        const match = (await windows()).find(({ node }) => node.name?.endsWith(marker));
        if (match) return match;
      }
    } finally {
      ctx.ui.setTitle(pane.title);
    }
  }

  async function move(hide: boolean, ctx: ExtensionContext) {
    const target = await locate(ctx);
    if (!target) return;
    const { node, workspace } = target;
    const selector = `[con_id=${node.id} pid=${pid}]`;
    if (hide) {
      if (!node.visible) return;
      saved ??= {
        id: node.id, tiled: node.type === "con",
        workspace: workspace.num != null && workspace.num >= 0 ? `number ${workspace.num}` : "current",
      };
      await run("swaymsg", [`${selector} move scratchpad`]);
    } else {
      // "scratchpad show" toggles and steals focus. Move only a still-hidden
      // window, preserving a manual reveal and its original tiling mode.
      if (workspace.name === "__i3_scratch") {
        await run("swaymsg", [`${selector} move workspace ${saved?.workspace ?? "current"}${saved?.tiled ? ", floating disable" : ""}`]);
      }
      saved = undefined;
    }
  }

  // UI prompt events are not awaited. Serialize them with fast settlements.
  return (hide: boolean, ctx: ExtensionContext) => {
    pending = pending.then(() => move(hide, ctx)).catch(error => ctx.ui.notify(String(error), "error"));
    return pending;
  };
}

export default function (pi: ExtensionAPI) {
  const windows = process.platform === "win32" && !!process.env.WT_SESSION;
  const wezterm = process.platform === "linux" && !!process.env.WEZTERM_PANE;
  const pid = wezterm && process.env.SWAYSOCK && process.env.WEZTERM_UNIX_SOCKET?.match(/\/gui-sock-(\d+)$/)?.[1];
  const sway = pid ? swayWindow(pi, Number(pid)) : undefined;
  let ready: ReadyState | undefined;
  let playback: AbortController | undefined;
  let minimizeOnStart = false;
  let minimized = false;
  let promptOpen = false;

  function setMinimized(hide: boolean, ctx: ExtensionContext) {
    if (hide && promptOpen) return;
    minimized = hide;
    if (windows) process.stdout.write(hide ? "\x1b[2t" : "\x1b[1t");
    else return sway?.(hide, ctx);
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
    const interactive = ctx.mode === "tui" && (windows || wezterm) && event.source === "interactive";
    if (interactive) clearReady();
    // An idle input can be handled locally or fail authentication without ever settling.
    if (!event.streamingBehavior) minimizeOnStart = interactive;
    else if (interactive && ctx.signal) void setMinimized(true, ctx);
  });

  pi.on("before_agent_start", (event) => {
    // Custom messages bypass input, including after a rejected prompt.
    if (event.messageType === "custom") minimizeOnStart = false;
  });

  pi.on("agent_start", (_event, ctx) => {
    playback?.abort();
    clearReady();
    if (!minimizeOnStart) return;
    minimizeOnStart = false;
    return setMinimized(true, ctx);
  });

  pi.on("ui_prompt_start", (_event, ctx) => {
    promptOpen = true;
    if (minimized) return setMinimized(false, ctx);
  });

  pi.on("ui_prompt_end", () => {
    promptOpen = false;
  });

  pi.on("agent_settled", (_event, ctx) => {
    if (ctx.mode !== "tui" || (process.platform !== "win32" && process.platform !== "linux")) return;

    void playSound(ctx);
    if (!windows && !wezterm) return;
    clearReady();
    const restored = setMinimized(false, ctx);
    ctx.ui.setWidget(widget, tui => {
      markReady(ctx, tui);
      return { render: () => [], invalidate: () => {} };
    });
    ctx.ui.setWidget(widget, undefined);
    return restored;
  });

  pi.on("session_shutdown", (_event, ctx) => {
    promptOpen = false;
    minimizeOnStart = false;
    playback?.abort();
    clearReady();
    if (minimized) return setMinimized(false, ctx);
  });
}
