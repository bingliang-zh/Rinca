"""Inspect the real published Windows entry points from Linux device labs."""
from pathlib import Path
import struct
import sys

installer = Path(sys.argv[1]).read_text(encoding='utf-8')
assert 'New-ScheduledTaskTrigger -AtLogOn -User $identity.Name' in installer
assert '-tray.exe' in installer and ' install-tray' in installer
image = Path(sys.argv[2]).read_bytes()


def subsystem(start):
    assert start >= 0 and image[start:start+2] == b'MZ', 'missing Windows executable'
    pe = start + struct.unpack_from('<I', image, start + 60)[0]
    assert image[pe:pe+4] == b'PE\0\0'
    return struct.unpack_from('<H', image, pe + 24 + 68)[0]


assert subsystem(0) == 3, 'CLI must retain console I/O'
assert subsystem(image.find(image[:64], 1)) == 2, 'embedded tray must use the GUI subsystem'
