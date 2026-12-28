import mermaid from "mermaid";
import type { Diagram } from "./mermaid-client.js";

// Diagrams can come from arbitrary files or model replies. Keep the SVG in an image,
// outside the page's DOM, and never install Mermaid's interactive handlers.
self.onmessage = async ({ data: { id, text } }: MessageEvent<{ id: number; text: string }>) => {
  let diagram: Diagram | null = null;
  try {
    const { svg, width } = await mermaid.render("diagram", text, {
      config: {
        securityLevel: "stricter",
        imageLabels: false,
        maxEdges: 500,
        theme: "auto",
        fontFamily: "system-ui, sans-serif",
        themeVariables: { nodePaddingX: 8, nodePaddingY: 10, strokeWidth: "1.5px", dropShadow: "none" },
        flowchart: { minNodeWidth: 0, rankSpacing: 26 },
      },
    });
    diagram = { src: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`, width };
  } catch {
    // Unsupported syntax leaves the original code block in place.
  }
  self.postMessage({ id, diagram });
};
