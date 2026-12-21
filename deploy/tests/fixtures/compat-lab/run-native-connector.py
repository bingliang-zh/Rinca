#!/usr/bin/env python3
"""Supply installer answers through a real controlling terminal on POSIX."""
import errno
import os
import pty
import sys

child, terminal = pty.fork()
if child == 0:
    os.execvp('bash', ['bash', sys.argv[1]])
answers = iter([(b'Configure pi-web-access', b'N\n'),
                (b'Pi working directory [', os.fsencode(sys.argv[2]) + b'\n'),
                (b'Configure this Hub for local Pi?', b'N\n')])
answer = next(answers)
pending = b''
try:
    while True:
        try:
            data = os.read(terminal, 8192)
        except OSError as error:
            if error.errno != errno.EIO:
                raise
            break
        if not data:
            break
        sys.stdout.buffer.write(data)
        if answer:
            prompt, text = answer
            pending = (pending + data)[-16384:]
            if prompt in pending:
                os.write(terminal, text)
                answer = next(answers, None)
                pending = b''
finally:
    os.close(terminal)
_, status = os.waitpid(child, 0)
sys.exit(os.waitstatus_to_exitcode(status) if os.WIFEXITED(status) else 1)
