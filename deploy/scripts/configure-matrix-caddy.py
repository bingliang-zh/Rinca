#!/usr/bin/env python3
"""Prepare exact-host Matrix AI routes without modifying unrelated Caddy sites."""
import argparse
import os
from pathlib import Path
import re

BEGIN = '# BEGIN ai-proxy-hub-matrix'
END = '# END ai-proxy-hub-matrix'


def matrix_config(current, template):
    if current.count(BEGIN) != current.count(END) or current.count(BEGIN) > 1:
        raise ValueError('Invalid managed Matrix Caddy block')
    if BEGIN in current:
        start = current.index(BEGIN)
        end = current.index(END, start) + len(END)
        if current[end:end + 1] == '\n':
            end += 1
        current = current[:start] + current[end:]
    # Remove only standalone exact-host legacy AI blocks. Braces in Caddy
    # placeholders balance on the same line. Wildcard/other sites are retained.
    pattern = r'(?m)^(?:https?://)?ai\.matrix\.local\.com[ \t]*\{[^\n]*\n'
    while match := re.search(pattern, current):
        start = match.start()
        depth = 0
        end = start
        for line in current[start:].splitlines(keepends=True):
            depth += line.count('{') - line.count('}')
            end += len(line)
            if depth == 0:
                break
        if depth != 0:
            raise ValueError('Unbalanced legacy Matrix Caddy site')
        current = current[:start] + current[end:]
    return current + ('' if not current or current.endswith('\n') else '\n') + BEGIN + '\n' + template.rstrip() + '\n' + END + '\n'


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--config', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    template = Path(__file__).resolve().parents[1] / 'caddy/Caddyfile.matrix.example'
    result = matrix_config(args.config.read_text(), template.read_text())
    fd = os.open(args.output, os.O_CREAT | os.O_TRUNC | os.O_WRONLY, 0o600)
    with os.fdopen(fd, 'w') as output:
        output.write(result)
