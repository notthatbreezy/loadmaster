import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

function collectTsxFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectTsxFiles(full));
    } else if (entry.isFile() && entry.name.endsWith(".tsx")) {
      results.push(full);
    }
  }
  return results;
}

describe("Canvas CSS class coverage", () => {
  it("defines every static lm-* class referenced in src/canvas/**/*.tsx inside src/canvas/styles.css", () => {
    const canvasRoot = path.resolve("src/canvas");
    const cssText = fs.readFileSync(path.join(canvasRoot, "styles.css"), "utf8");

    const definedClasses = new Set<string>();
    const cssClassRe = /\.((?:lm)-[a-zA-Z0-9_-]+)/g;
    let m: RegExpExecArray | null;
    while ((m = cssClassRe.exec(cssText)) !== null) {
      if (m[1]) definedClasses.add(m[1]);
    }

    const referencedClasses = new Set<string>();
    const tsxFiles = collectTsxFiles(canvasRoot);
    // Match static lm-* tokens inside className strings/templates, excluding CSS custom properties (--lm-*)
    // and dynamic prefixes ending in "-" right before "${" (e.g. `lm-md-h${level}`).
    const tokenRe = /(?<![a-zA-Z0-9_-])(lm-[a-zA-Z0-9_-]+)(?!\$\{)/g;

    for (const file of tsxFiles) {
      const content = fs.readFileSync(file, "utf8");
      let match: RegExpExecArray | null;
      while ((match = tokenRe.exec(content)) !== null) {
        const cls = match[1];
        if (!cls || cls.endsWith("-")) continue;
        // Skip string-literal values that are clearly not CSS classes (e.g., data/id prefixes if any)
        const idx = match.index;
        const before = content.slice(Math.max(0, idx - 2), idx);
        if (before === "--") continue;
        referencedClasses.add(cls);
      }
    }

    const missing = [...referencedClasses].filter((cls) => !definedClasses.has(cls)).sort();
    expect(missing).toEqual([]);
  });
});
