import React from "react";

function isSafeHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

/**
 * Render inline Markdown tokens (bold, italic, inline code, and safe http/https links)
 * strictly as React elements with no raw HTML injection.
 */
function renderInline(text: string, keyPrefix: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  const tokenRe = /`([^`]+)`|\*\*([^*]+)\*\*|__([^_]+)__|\*([^*]+)\*|_([^_]+)_|\[([^\]]+)\]\(([^)\s]+)\)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }
    const key = `${keyPrefix}-i${idx++}`;
    if (match[1] !== undefined) {
      nodes.push(
        <code key={key} className="lm-md-code">
          {match[1]}
        </code>,
      );
    } else if (match[2] !== undefined || match[3] !== undefined) {
      nodes.push(<strong key={key}>{match[2] ?? match[3]}</strong>);
    } else if (match[4] !== undefined || match[5] !== undefined) {
      nodes.push(<em key={key}>{match[4] ?? match[5]}</em>);
    } else if (match[6] !== undefined && match[7] !== undefined) {
      const label = match[6];
      const href = match[7];
      if (isSafeHttpUrl(href)) {
        nodes.push(
          <a
            key={key}
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            className="lm-md-link"
          >
            {label}
          </a>,
        );
      } else {
        nodes.push(label);
      }
    }
    lastIndex = tokenRe.lastIndex;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }
  return nodes;
}

/**
 * Lightweight XSS-safe React Markdown renderer supporting headings, paragraphs,
 * fenced code blocks, unordered/ordered lists, task checkboxes, blockquotes,
 * and inline formatting.
 */
export function MarkdownContent({ text }: { text: string }) {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const blocks: React.ReactNode[] = [];
  let i = 0;
  let blockKey = 0;

  while (i < lines.length) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();

    if (trimmed.length === 0) {
      i += 1;
      continue;
    }

    // Fenced code block
    if (trimmed.startsWith("```")) {
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !(lines[i] ?? "").trim().startsWith("```")) {
        codeLines.push(lines[i] ?? "");
        i += 1;
      }
      if (i < lines.length) i += 1; // closing fence
      blocks.push(
        <pre key={`b${blockKey++}`} className="lm-md-pre">
          <code>{codeLines.join("\n")}</code>
        </pre>,
      );
      continue;
    }

    // Heading (# / ## / ###)
    const headingMatch = /^(#{1,3})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      const content = renderInline(headingMatch[2]!, `h${blockKey}`);
      const Tag = level === 1 ? "h4" : level === 2 ? "h5" : "h6";
      blocks.push(
        <Tag key={`b${blockKey++}`} className={`lm-md-h lm-md-h${level}`}>
          {content}
        </Tag>,
      );
      i += 1;
      continue;
    }

    // Blockquote
    if (trimmed.startsWith("> ")) {
      const quoteLines: string[] = [];
      while (i < lines.length && (lines[i] ?? "").trim().startsWith("> ")) {
        quoteLines.push((lines[i] ?? "").trim().slice(2));
        i += 1;
      }
      blocks.push(
        <blockquote key={`b${blockKey++}`} className="lm-md-quote">
          {renderInline(quoteLines.join(" "), `q${blockKey}`)}
        </blockquote>,
      );
      continue;
    }

    // Unordered or task list
    if (/^[-*]\s+/.test(trimmed)) {
      const items: React.ReactNode[] = [];
      let itemIdx = 0;
      while (i < lines.length && /^[-*]\s+/.test((lines[i] ?? "").trim())) {
        const rawItem = (lines[i] ?? "").trim().replace(/^[-*]\s+/, "");
        const taskMatch = /^\[([ xX])\]\s+(.*)$/.exec(rawItem);
        if (taskMatch) {
          const checked = taskMatch[1]!.toLowerCase() === "x";
          items.push(
            <li key={`li${itemIdx++}`} className="lm-md-task-item">
              <input type="checkbox" checked={checked} readOnly tabIndex={-1} />
              <span>{renderInline(taskMatch[2]!, `t${blockKey}-${itemIdx}`)}</span>
            </li>,
          );
        } else {
          items.push(
            <li key={`li${itemIdx++}`}>
              {renderInline(rawItem, `u${blockKey}-${itemIdx}`)}
            </li>,
          );
        }
        i += 1;
      }
      blocks.push(
        <ul key={`b${blockKey++}`} className="lm-md-list">
          {items}
        </ul>,
      );
      continue;
    }

    // Ordered list
    if (/^\d+\.\s+/.test(trimmed)) {
      const items: React.ReactNode[] = [];
      let itemIdx = 0;
      while (i < lines.length && /^\d+\.\s+/.test((lines[i] ?? "").trim())) {
        const rawItem = (lines[i] ?? "").trim().replace(/^\d+\.\s+/, "");
        items.push(
          <li key={`li${itemIdx++}`}>
            {renderInline(rawItem, `o${blockKey}-${itemIdx}`)}
          </li>,
        );
        i += 1;
      }
      blocks.push(
        <ol key={`b${blockKey++}`} className="lm-md-list lm-md-ol">
          {items}
        </ol>,
      );
      continue;
    }

    // Paragraph (coalesce contiguous plain lines)
    const paraLines: string[] = [];
    while (i < lines.length) {
      const next = (lines[i] ?? "").trim();
      if (
        next.length === 0 ||
        next.startsWith("```") ||
        /^#{1,3}\s+/.test(next) ||
        next.startsWith("> ") ||
        /^[-*]\s+/.test(next) ||
        /^\d+\.\s+/.test(next)
      ) {
        break;
      }
      paraLines.push(next);
      i += 1;
    }
    blocks.push(
      <p key={`b${blockKey++}`} className="lm-md-p">
        {renderInline(paraLines.join(" "), `p${blockKey}`)}
      </p>,
    );
  }

  return <div className="lm-md">{blocks}</div>;
}
