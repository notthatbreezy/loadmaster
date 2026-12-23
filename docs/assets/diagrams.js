/* Keep source available until rendering succeeds, and after it as a disclosure. */
document.addEventListener("DOMContentLoaded", async () => {
  const blocks = [...document.querySelectorAll("pre > code.language-mermaid")];
  if (!blocks.length || !window.mermaid) return;
  const dark = document.documentElement.dataset.bsTheme === "dark";
  window.mermaid.initialize({
    startOnLoad: false,
    securityLevel: "strict",
    theme: "base",
    themeVariables: {
      primaryColor: dark ? "#161b22" : "#ddf4ff",
      primaryTextColor: dark ? "#e6edf3" : "#1f2328",
      primaryBorderColor: dark ? "#58a6ff" : "#0969da",
      lineColor: dark ? "#b1bac4" : "#59636e",
      secondaryColor: dark ? "#21262d" : "#f6f8fa",
      tertiaryColor: dark ? "#21262d" : "#f6f8fa",
      edgeLabelBackground: dark ? "#21262d" : "#f6f8fa",
      fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Arial, sans-serif'
    },
    flowchart: { useMaxWidth: true }
  });
  for (const [index, code] of blocks.entries()) {
    const pre = code.parentElement;
    const figure = document.createElement("figure");
    figure.className = "diagram";
    const rendered = document.createElement("div");
    rendered.className = "diagram-render";
    rendered.setAttribute("role", "img");
    rendered.setAttribute("tabindex", "0");
    rendered.setAttribute("aria-label", `Workflow diagram: ${pre.previousElementSibling?.textContent || "see adjacent description"}`);
    const details = document.createElement("details");
    const summary = document.createElement("summary");
    summary.textContent = "Diagram source (Mermaid)";
    pre.before(figure);
    figure.append(rendered, details);
    details.append(summary, pre);
    details.open = true;
    try {
      const result = await window.mermaid.render(`workflow-diagram-${index}`, code.textContent);
      rendered.innerHTML = result.svg;
      details.open = false;
    } catch (error) {
      rendered.classList.add("diagram-error");
      rendered.textContent = "Diagram could not render. Read the description and source below.";
      console.error("Loadmaster documentation diagram failed", error);
    }
  }
});
