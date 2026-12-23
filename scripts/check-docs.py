"""Check static docs links and the canonical starter diagrams without networking."""

import re
import sys
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import unquote, urlsplit


class Page(HTMLParser):
    def __init__(self, content):
        super().__init__()
        self.ids = set()
        self.links = []
        self.mermaid_count = 0
        self.diagram_sources = []
        self.current_diagram = None
        self.feed(content)

    def handle_starttag(self, tag, attrs):
        attributes = dict(attrs)
        if "id" in attributes:
            self.ids.add(attributes["id"])
        for key in ("href", "src"):
            if attributes.get(key):
                self.links.append(attributes[key])
        if tag == "code" and "language-mermaid" in attributes.get("class", "").split():
            self.mermaid_count += 1
            self.current_diagram = ""

    def handle_data(self, data):
        if self.current_diagram is not None:
            self.current_diagram += data

    def handle_endtag(self, tag):
        if tag == "code" and self.current_diagram is not None:
            self.diagram_sources.append(self.current_diagram.strip())
            self.current_diagram = None


def check(site):
    root = Path(__file__).resolve().parent.parent
    errors = []
    pages = {path.resolve(): Page(path.read_text(encoding="utf-8"))
             for path in site.rglob("*.html")}
    if not pages:
        raise SystemExit("No built HTML found; run mkdocs build first.")

    for path, page in pages.items():
        for link in page.links:
            url = urlsplit(link)
            if url.scheme or url.netloc:
                continue
            decoded = unquote(url.path)
            if decoded.startswith("/loadmaster/"):
                target = site / decoded.removeprefix("/loadmaster/")
            elif decoded.startswith("/"):
                errors.append(f"{path.relative_to(site)}: root-relative link omits /loadmaster/: {link}")
                continue
            else:
                target = path.parent / decoded if decoded else path
            target = target.resolve()
            if target.is_dir():
                target = target / "index.html"
            if not target.is_relative_to(site) or not target.exists():
                errors.append(f"{path.relative_to(site)}: missing target {link}")
            elif url.fragment and target in pages and unquote(url.fragment) not in pages[target].ids:
                errors.append(f"{path.relative_to(site)}: missing fragment {link}")

    readme = (root / "README.md").read_text(encoding="utf-8")
    starters = ["getting-started", "session-wake", "pr-review-watch",
                "pr-reviewer-watch", "pr-portfolio-watch", "dev-feature-lifecycle"]
    source = (root / "docs" / "starters.md").read_text(encoding="utf-8")
    blocks = re.findall(r"```mermaid\n(.*?)```", source, re.S)
    if len(blocks) != 6 or source.count("```text\n") != 6:
        errors.append("Built-in workflows must contain six prompts and six diagrams.")
    built = pages.get((site / "starters" / "index.html").resolve())
    if not built or built.mermaid_count != 6:
        errors.append("Site starters page must contain the same six Mermaid diagrams.")
    elif built.diagram_sources != [block.strip() for block in blocks]:
        errors.append("Site diagram source differs from docs/starters.md.")
    built_text = (site / "starters" / "index.html").read_text(encoding="utf-8") if built else ""
    for name in starters:
        if f"workflows/{name}.yaml" not in source or f"workflows/{name}.yaml" not in built_text:
            errors.append(f"Missing canonical YAML link for {name}.")
    install = pages.get(site / "install" / "index.html")
    if not install or "installation" not in install.ids or (root / "docs" / "install.md").exists():
        errors.append("Installation must come from README.md.")
    if "docs/starters.md" not in readme or "```mermaid" in readme:
        errors.append("Link README to docs/starters.md without duplicating diagrams.")
    index_source = (root / "docs" / "index.md").read_text(encoding="utf-8")
    for guide in ("how-to/git-branch-watch", "reference/custom-actions"):
        if site / guide / "index.html" not in pages:
            errors.append(f"Missing optional action guide: {guide}.")
    for reader_page in (root / "docs").rglob("*.md"):
        if reader_page.name != "index.md" and reader_page.relative_to(root / "docs").as_posix() not in index_source:
            errors.append(f"Home page lacks a task link to {reader_page.relative_to(root / 'docs')}.")

    private_markers = re.compile(
        r"[A-Za-z]:[\\/](?:Users|Projects)[\\/]|"
        r"AppData[\\/]|copilot-worktrees|build-machine|@users\.noreply",
        re.I,
    )
    editorial_markers = re.compile(
        r"Di.taxis|source of truth|Source and availability|"
        r"Documentation built with|canonical Markdown|"
        r"Pages build includes|local preparation|publication review|"
        r"Documentation title|new examples use|README diagram",
        re.I,
    )
    for path in [root / "README.md", *(root / "docs").rglob("*.md")]:
        content = path.read_text(encoding="utf-8")
        if editorial_markers.search(content):
            errors.append(f"Contributor-only commentary in {path.relative_to(root)}.")
        if private_markers.search(content):
            errors.append(f"Private machine/account marker in {path.relative_to(root)}.")
        for target in re.findall(r"\[[^\]]+\]\(([^)]+)\)", content):
            url = urlsplit(target)
            if url.scheme or url.netloc or not url.path:
                continue
            destination = (path.parent / unquote(url.path)).resolve()
            if not destination.is_relative_to(root) or not destination.exists():
                errors.append(f"{path.relative_to(root)}: missing repository link {target}")
    for path in site.rglob("*"):
        if path.is_file() and path.suffix in {".html", ".js", ".css", ".json", ".xml", ".svg"}:
            if private_markers.search(path.read_text(encoding="utf-8")):
                errors.append(f"Private machine/account marker in {path.relative_to(site)}.")
    for path in pages:
        if editorial_markers.search(path.read_text(encoding="utf-8")):
            errors.append(f"Contributor-only commentary in rendered {path.relative_to(site)}.")
    for forbidden in ["how-to/contribute", "how-to/docs-site"]:
        if (site / forbidden).exists():
            errors.append(f"Contributor-only page published at {forbidden}.")

    if errors:
        raise SystemExit("\n".join(errors))
    print(f"Checked {len(pages)} HTML pages: links, assets, fragments, six canonical diagrams, private markers.")


if __name__ == "__main__":
    check(Path(sys.argv[1] if len(sys.argv) > 1 else "site").resolve())
