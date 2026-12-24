"""Drive a real PTY, submitting the command over stdin, never argv/history."""
import errno
import os
import pty
import select
import signal
import time


def interact(command, steps, timeout=180, secrets=(), forbidden=(), exit_code=0):
    # Each tuple is (literal output, optional answer). Never echo the raw
    # transcript: downloads, PTY echo and subprocess diagnostics can be sensitive.
    reader, writer = os.pipe()
    pid, terminal = pty.fork()
    if pid == 0:
        os.close(writer)
        os.dup2(reader, 0)
        os.close(reader)
        os.execvp('bash', ['bash', '-o', 'pipefail', '-s'])
    os.close(reader)
    deadline = time.monotonic() + timeout
    completed = False
    answers = []
    transcript = b''
    position = index = 0
    try:
        with os.fdopen(writer, 'w') as source:
            source.write(command + '\n')
        while True:
            left = deadline - time.monotonic()
            if left <= 0 or not select.select([terminal], [], [], left)[0]:
                raise AssertionError(f'terminal timeout before step {index + 1}')
            try:
                data = os.read(terminal, 8192)
            except OSError as error:
                if error.errno != errno.EIO:
                    raise
                break
            if not data:
                break
            transcript += data
            if len(transcript) > 2**20:
                raise AssertionError('terminal output limit exceeded')
            while index < len(steps):
                expected, answer = steps[index]
                start = transcript.find(expected.encode(), position)
                if start < 0:
                    break
                position = start + len(expected.encode())
                if answer is not None:
                    os.write(terminal, (answer + '\n').encode())
                    answers.append(index)
                index += 1
        while True:
            child, status = os.waitpid(pid, os.WNOHANG)
            if child:
                completed = True
                break
            if time.monotonic() >= deadline:
                raise AssertionError('terminal exit timed out')
            time.sleep(0.05)
        output = transcript.decode(errors='replace')
        if any(value and value in output for value in secrets):
            raise AssertionError('credential printed by installer')
        if any(text in output for text in forbidden):
            raise AssertionError('unexpected output or interactive prompt')
        if any(output.count(text) != 1 for text, answer in steps if answer is not None):
            raise AssertionError('missing or repeated prompt')
        if index != len(steps) or os.waitstatus_to_exitcode(status) != exit_code:
            raise AssertionError(f'installer stopped after {index}/{len(steps)} checks (status {status})')
        return answers
    finally:
        if not completed:
            try:
                os.killpg(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            os.waitpid(pid, 0)
        os.close(terminal)
