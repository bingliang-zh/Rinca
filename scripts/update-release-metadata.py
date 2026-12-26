#!/usr/bin/env python3
"""Update app-metadata.json from git tags.

The script preserves existing changelog text and only generates entries for
tags missing from app-metadata.json.
"""

from __future__ import annotations

import argparse
import json
import subprocess
from dataclasses import dataclass
from pathlib import Path


PRERELEASE_MARKERS = ("-", "preview", "alpha", "beta", "rc")


@dataclass(frozen=True)
class TagInfo:
    name: str
    version: str
    date: str
    subject: str


def run_git(repo: Path, args: list[str]) -> str:
    return subprocess.check_output(["git", "-C", str(repo), *args], text=True).strip()


def repo_root(path: Path) -> Path:
    return Path(run_git(path, ["rev-parse", "--show-toplevel"]))


def is_prerelease(version: str) -> bool:
    lowered = version.lower()
    return any(marker in lowered for marker in PRERELEASE_MARKERS)


def list_tags(repo: Path) -> list[TagInfo]:
    fmt = "%(refname:short)%09%(creatordate:short)%09%(subject)"
    raw = run_git(repo, ["tag", "--sort=creatordate", f"--format={fmt}"])
    tags: list[TagInfo] = []
    for line in raw.splitlines():
        if not line.strip():
            continue
        name, date, subject = (line.split("\t", 2) + ["", ""])[:3]
        version = name[1:] if name.startswith("v") else name
        tags.append(TagInfo(name=name, version=version, date=date, subject=subject))
    return tags


def commit_subjects(repo: Path, previous: str | None, current: str) -> list[str]:
    rev_range = f"{previous}..{current}" if previous else current
    raw = run_git(repo, ["log", "--reverse", "--pretty=format:%s", rev_range])
    subjects = []
    for subject in raw.splitlines():
        cleaned = subject.strip()
        if cleaned and not cleaned.startswith("Merge "):
            subjects.append(cleaned)
    return subjects


def sentence_from_subject(subject: str) -> str:
    text = subject.strip()
    for prefix in ("feat:", "fix:", "docs:", "build:", "chore:", "refactor:", "test:"):
        if text.startswith(prefix):
            text = text[len(prefix):].strip()
    if text.startswith("(") and "):" in text:
        text = text.split("):", 1)[1].strip()
    if not text:
        return "Updated release contents."
    return text[0].upper() + text[1:].rstrip(".") + "."


def generated_entry(repo: Path, tags: list[TagInfo], index: int) -> dict:
    tag = tags[index]
    previous = tags[index - 1].name if index > 0 else None
    subjects = commit_subjects(repo, previous, tag.name)
    changes = [sentence_from_subject(s) for s in subjects[-12:]]
    if not changes:
        changes = ["Updated release contents."]
    title = tag.subject.strip()
    if not title or title == tag.name:
        title = changes[-1].rstrip(".")
    return {
        "version": tag.version,
        "date": tag.date,
        "title": sentence_from_subject(title).rstrip("."),
        "changes": changes,
    }


def build_metadata(repo: Path) -> dict:
    metadata_path = repo / "app-metadata.json"
    existing = {}
    if metadata_path.exists():
        existing = json.loads(metadata_path.read_text())
    existing_entries = {
        entry.get("version"): entry
        for entry in existing.get("changelog", [])
        if isinstance(entry, dict) and entry.get("version")
    }

    tags = list_tags(repo)
    if not tags:
        raise SystemExit("No git tags found.")

    stable_tags = [tag for tag in tags if not is_prerelease(tag.version)]
    current = (stable_tags or tags)[-1].version

    entries = []
    for index, tag in reversed(list(enumerate(tags))):
        entry = existing_entries.get(tag.version)
        if entry is None:
            entry = generated_entry(repo, tags, index)
        entries.append(entry)

    # A history rewrite can leave only the most recent release tags. Keep
    # the older published notes in their original order, not untagged drafts
    # above the newest release. Git still determines the current version.
    tagged = {tag.version for tag in tags}
    reached_release = False
    for version, entry in existing_entries.items():
        if version in tagged:
            reached_release = True
        elif reached_release:
            entries.append(entry)

    return {"version": current, "changelog": entries}


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--repo", default=".", help="Path inside the ai-proxy-hub repo")
    parser.add_argument("--write", action="store_true", help="Write app-metadata.json")
    args = parser.parse_args()

    root = repo_root(Path(args.repo).resolve())
    metadata = build_metadata(root)
    text = json.dumps(metadata, indent=2, ensure_ascii=True) + "\n"
    if args.write:
        (root / "app-metadata.json").write_text(text)
    else:
        print(text, end="")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
