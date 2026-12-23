"""Expose the canonical README inside the docs without copying source files."""

import re
import posixpath
from pathlib import Path

from mkdocs.structure.files import File


def on_files(files, config):
    readme = Path(config.config_file_path).parent / "README.md"
    content = readme.read_text(encoding="utf-8")

    def site_link(match):
        label, target = match.groups()
        target = target.removeprefix("./")
        if target.startswith("docs/"):
            target = target.removeprefix("docs/")
        elif target.startswith(("workflows/", "playbooks/", "src/")) or target == "THIRD_PARTY_NOTICES.md":
            target = f"{config.repo_url}/blob/main/{target}"
        return f"[{label}]({target})"

    content = re.sub(r"\[([^\]]+)\]\(([^)]+)\)", site_link, content)
    files.append(File.generated(config, "starters.md", content=content))
    return files


def on_page_markdown(markdown, page, config, files):
    """Translate repository links while preserving their Markdown originals."""
    parent = posixpath.dirname(page.file.src_uri)

    def resolve_link(match):
        label, target = match.groups()
        path, separator, anchor = target.partition("#")
        resolved = posixpath.normpath(posixpath.join("docs", parent, path))
        if resolved == "README.md":
            path = posixpath.relpath("starters.md", parent or ".")
        elif resolved.startswith(("src/", "workflows/", "playbooks/")):
            path = f"{config.repo_url}/blob/main/{resolved}"
        else:
            return match.group(0)
        return f"[{label}]({path}{separator}{anchor})"

    return re.sub(r"\[([^\]]+)\]\(([^)]+)\)", resolve_link, markdown)


def on_page_context(context, page, config, nav):
    if page.file.src_uri == "starters.md":
        page.edit_url = f"{config.repo_url}/edit/main/README.md"
    return context
