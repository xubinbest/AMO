export interface Diagram {
  src: string;
  width: number;
}

// One worker per window, started only for a complete Mermaid fence. Keep the source visible
// if a diagram cannot be drawn, and ignore replies for blocks that have gone away.
let worker: Worker | undefined;
let nextId = 0;
const pending = new Map<number, (diagram: Diagram) => void>();

export function requestDiagram(text: string, ready: (diagram: Diagram) => void) {
  if (!text.trim() || text.length > 50_000) return;
  const id = ++nextId;
  try {
    if (!worker) {
      worker = new Worker(new URL("./mermaid.worker.ts", import.meta.url), { type: "module" });
      worker.onmessage = ({ data }: MessageEvent<{ id: number; diagram: Diagram | null }>) => {
        const done = pending.get(data.id);
        pending.delete(data.id);
        if (data.diagram) done?.(data.diagram);
      };
      worker.onerror = () => {
        worker?.terminate();
        worker = undefined;
        pending.clear();
      };
    }
    worker.postMessage({ id, text });
    pending.set(id, ready);
    return () => { pending.delete(id); };
  } catch {
    // Workers may be unavailable in this window.
  }
}
