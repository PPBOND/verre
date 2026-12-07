export const CELL_WIDTH = 8;
export const CELL_HEIGHT = 18;
export const INSET = 8;

type Span = [column: number, width: number, foreground: number, background: number, style: number, text: string];

export type Frame = {
  revision: number;
  full: boolean;
  cols: number;
  rows: number;
  offset: number;
  history: number;
  background: number;
  cursor: [row: number, column: number, shape: "block" | "underline" | "beam"] | null;
  appCursor: boolean;
  altScreen: boolean;
  exitCode: number | null;
  lines: [row: number, spans: Span[]][];
};

export const rgb = (value: number) => `#${value.toString(16).padStart(6, "0")}`;

export function terminalSize(view: HTMLElement) {
  return {
    cols: Math.max(2, Math.min(320, Math.floor((view.clientWidth - 2 * INSET) / CELL_WIDTH))),
    rows: Math.max(1, Math.min(100, Math.floor((view.clientHeight - 2 * INSET) / CELL_HEIGHT))),
  };
}

export function paintFrame(canvas: HTMLCanvasElement, frame: Frame, dpr: number) {
  const width = frame.cols * CELL_WIDTH;
  const height = frame.rows * CELL_HEIGHT;
  const pxWidth = Math.round(width * dpr);
  const pxHeight = Math.round(height * dpr);
  if (canvas.width !== pxWidth || canvas.height !== pxHeight) {
    canvas.width = pxWidth;
    canvas.height = pxHeight;
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
  }
  const ctx = canvas.getContext("2d", { alpha: false });
  if (!ctx) return;
  ctx.setTransform(pxWidth / width, 0, 0, pxHeight / height, 0, 0);
  ctx.textBaseline = "alphabetic";
  const background = rgb(frame.background);
  if (frame.full) {
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, width, height);
  }
  let lastStyle = -1;
  let spacing = "0px";
  for (const [row, spans] of frame.lines) {
    const y = row * CELL_HEIGHT;
    if (!frame.full) {
      ctx.fillStyle = background;
      ctx.fillRect(0, y, width, CELL_HEIGHT);
    }
    for (const [col, cells, , bg] of spans) {
      if (bg === frame.background) continue;
      ctx.fillStyle = rgb(bg);
      ctx.fillRect(col * CELL_WIDTH, y, cells * CELL_WIDTH, CELL_HEIGHT);
    }
    for (const [col, cells, fg, , style, value] of spans) {
      const x = col * CELL_WIDTH;
      const spanWidth = cells * CELL_WIDTH;
      ctx.fillStyle = rgb(fg);
      if ((style & 3) !== lastStyle) {
        lastStyle = style & 3;
        ctx.font = `${style & 2 ? "italic " : ""}${style & 1 ? "bold " : ""}13px Consolas, "Cascadia Mono", monospace`;
        ctx.letterSpacing = "0px";
        spacing = `${CELL_WIDTH - ctx.measureText("M").width}px`;
      }
      // Keep ASCII runs on the same cell grid as full-width glyphs.
      if (value.length > 1 && /^[ -~]+$/.test(value)) {
        ctx.letterSpacing = spacing;
        ctx.fillText(value, x, y + 13, spanWidth);
      } else {
        ctx.letterSpacing = "0px";
        ctx.fillText(value, x, y + 13, spanWidth);
      }
      if (style & 4) ctx.fillRect(x, y + 15, spanWidth, 1);
      if (style & 8) ctx.fillRect(x, y + 9, spanWidth, 1);
    }
  }
}

const keys: Record<string, string> = {
  Enter: "\r", Backspace: "\x7f", Escape: "\x1b", Tab: "\t",
  Insert: "\x1b[2~", Delete: "\x1b[3~", PageUp: "\x1b[5~", PageDown: "\x1b[6~",
  F1: "\x1bOP", F2: "\x1bOQ", F3: "\x1bOR", F4: "\x1bOS",
  F5: "\x1b[15~", F6: "\x1b[17~", F7: "\x1b[18~", F8: "\x1b[19~",
  F9: "\x1b[20~", F10: "\x1b[21~", F11: "\x1b[23~", F12: "\x1b[24~",
};
const cursorKeys: Record<string, string> = {
  ArrowUp: "A", ArrowDown: "B", ArrowRight: "C", ArrowLeft: "D", Home: "H", End: "F",
};

export function terminalKey(event: KeyboardEvent, appCursor: boolean): string | undefined {
  const { key, ctrlKey, altKey, shiftKey, metaKey } = event;
  if (event.isComposing || event.keyCode === 229 || event.getModifierState("AltGraph") || metaKey) return;
  const cursor = cursorKeys[key];
  if (cursor) {
    const modifier = 1 + Number(shiftKey) + 2 * Number(altKey) + 4 * Number(ctrlKey);
    return modifier > 1 ? `\x1b[1;${modifier}${cursor}` : `\x1b${appCursor ? "O" : "["}${cursor}`;
  }
  if (key === "Tab" && shiftKey) return "\x1b[Z";
  const upper = key.toUpperCase();
  if (ctrlKey && upper.length === 1) {
    const code = upper.charCodeAt(0);
    if (upper === " " || upper === "@") return "\0";
    if (code >= 65 && code <= 95) return (altKey ? "\x1b" : "") + String.fromCharCode(code & 31);
  }
  if (key in keys) return (altKey ? "\x1b" : "") + keys[key];
  if (altKey && key.length === 1 && !ctrlKey) return "\x1b" + key;
}
