import { screen, type BrowserWindow, type Rectangle } from "electron";

// macOS has no setShape. Chromium pointer events alone miss draggable title bars and a bot that
// moves underneath a stationary cursor. Test the same DIP rectangles against the system pointer.
interface HitTest {
  rects: Rectangle[];
  through: boolean;
  update(): void;
}
const tests = new WeakMap<BrowserWindow, HitTest>();

function macHitTest(win: BrowserWindow): HitTest {
  const existing = tests.get(win);
  if (existing) return existing;
  let last: boolean | undefined;
  let timer: NodeJS.Timeout | undefined;
  const state: HitTest = {
    rects: [],
    through: false,
    update() {
      if (win.isDestroyed() || !win.isVisible()) return;
      const point = screen.getCursorScreenPoint();
      const bounds = win.getContentBounds();
      const x = point.x - bounds.x;
      const y = point.y - bounds.y;
      const ignore = state.through || !state.rects.some((r) => x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height);
      if (ignore === last) return;
      win.setIgnoreMouseEvents(ignore, { forward: true });
      last = ignore;
    },
  };
  const start = () => {
    timer ??= setInterval(state.update, 33);
    state.update();
  };
  const stop = () => {
    clearInterval(timer);
    timer = undefined;
  };
  win.on("show", start);
  win.on("hide", stop);
  win.once("closed", stop);
  tests.set(win, state);
  if (win.isVisible()) start();
  return state;
}

export function setOverlayShape(win: BrowserWindow, rects: Rectangle[]): void {
  if (process.platform !== "darwin") return win.setShape(rects);
  const state = macHitTest(win);
  state.rects = rects;
  state.update();
}

export function setOverlayThrough(win: BrowserWindow, through: boolean): void {
  if (process.platform !== "darwin") return win.setIgnoreMouseEvents(through, { forward: true });
  const state = macHitTest(win);
  state.through = through;
  state.update();
}
