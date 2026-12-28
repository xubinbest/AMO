import { render } from "katex";
import "katex/dist/katex.min.css";
import { memo } from "react";

/** KaTeX owns only this span's children. Keep a single copy of the text for find and annotation ranges. */
export default memo(function MathFormula({ source }: { source: string }) {
  const tex = source.slice(2, -2).trim();
  const displayMode = !source.startsWith("\\(");
  return (
    <span
      className={displayMode ? "md-math md-math-display" : "md-math"}
      role="math"
      aria-label={tex}
      ref={(el) => {
        if (!el) return;
        try {
          render(tex, el, {
            displayMode,
            output: "html",
            strict: "ignore", // Replies often use Chinese labels directly in math mode.
            trust: false,
            maxSize: 20,
            throwOnError: true,
          });
        } catch {
          el.textContent = source;
        }
      }}
    />
  );
});
