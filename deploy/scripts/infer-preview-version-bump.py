#!/usr/bin/env python3
"""Infer a preview SemVer bump from conventional commits since a stable tag."""

from __future__ import annotations

import argparse
import re
import subprocess
from dataclasses import dataclass

HEADER = re.compile(r"^(?P<type>[a-z][a-z0-9-]*)(?:\([^\n)]*\))?(?P<breaking>!)?:", re.I)
BREAKING_BODY = re.compile(r"^\s*BREAKING CHANGE:\s*\S", re.I | re.M)
PREVIEW_PREP = re.compile(r"^chore: prepare \S+ preview candidate$", re.I)


@dataclass(frozen=True)
class Inference:
    bump: str
    version: str
    commit_count: int
    feature_count: int
    breaking_count: int
    ignored_prep_count: int
    policy_note: str = ""

    @property
    def summary(self) -> str:
        summary = (f"{self.commit_count} commits; {self.feature_count} feat; "
                   f"{self.breaking_count} breaking; {self.ignored_prep_count} preview-prep ignored")
        return f"{summary}; {self.policy_note}" if self.policy_note else summary


def next_version(base: str, bump: str) -> str:
    match = re.fullmatch(r"v?(\d+)\.(\d+)\.(\d+)", base)
    if not match:
        raise ValueError(f"invalid stable base version: {base}")
    major, minor, patch = map(int, match.groups())
    if bump == "major":
        major, minor, patch = major + 1, 0, 0
    elif bump == "minor":
        minor, patch = minor + 1, 0
    elif bump == "patch":
        patch += 1
    else:
        raise ValueError(f"invalid bump: {bump}")
    return f"{major}.{minor}.{patch}"


def infer(messages: list[str], base: str, override: str = "auto") -> Inference:
    useful = [message.strip() for message in messages if message.strip()]
    ignored = [message for message in useful if PREVIEW_PREP.fullmatch(message.splitlines()[0])]
    useful = [message for message in useful if message not in ignored]
    headers = [HEADER.match(message.splitlines()[0]) for message in useful]
    breaking = sum(bool((header and header.group("breaking")) or BREAKING_BODY.search(message))
                   for message, header in zip(useful, headers))
    features = sum(bool(header and header.group("type").lower() == "feat")
                   for header in headers)
    policy_note = ""
    if override != "auto":
        bump = override
    elif breaking and int(base.removeprefix("v").split(".")[0]) == 0:
        bump, policy_note = "minor", "0.x breaking changes use minor"
    else:
        bump = "major" if breaking else "minor" if features else "patch"
    return Inference(bump, next_version(base, bump), len(useful), features, breaking,
                     len(ignored), policy_note)


def git_messages(repo: str, base_tag: str, head: str) -> list[str]:
    output = subprocess.check_output(
        ["git", "-C", repo, "log", "--format=%s%n%b%x00", f"{base_tag}..{head}"],
        text=True,
    )
    return [message.strip() for message in output.split("\0") if message.strip()]


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", required=True)
    parser.add_argument("--base-tag", required=True)
    parser.add_argument("--head", required=True)
    parser.add_argument("--bump", choices=("auto", "major", "minor", "patch"), default="auto")
    args = parser.parse_args()
    result = infer(git_messages(args.repo, args.base_tag, args.head), args.base_tag, args.bump)
    print("\t".join((result.bump, result.version, result.summary)))


if __name__ == "__main__":
    main()
