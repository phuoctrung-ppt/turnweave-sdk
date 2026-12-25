"""POSIX terminal driver for the local built-CLI LSP smoke fixture."""
import os
import pty
import select
import struct
import sys
import termios
import fcntl
import time

master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 36, 140, 0, 0))
pid = os.fork()
if pid == 0:
    os.setsid()
    for fd in (0, 1, 2):
        os.dup2(slave, fd)
    os.close(master)
    os.close(slave)
    os.execv(sys.argv[1], sys.argv[1:])
os.close(slave)
started = time.monotonic()
sent = False
submitted = False
try:
    while time.monotonic() - started < 35:
        if not sent and time.monotonic() - started > 1:
            os.write(master, b'Inspect and update value, then verify it')
            sent = True
        if not submitted and time.monotonic() - started > 1.3:
            os.write(master, b'\r')
            submitted = True
        readable, _, _ = select.select([master, sys.stdin.fileno()], [], [], 0.05)
        for fd in readable:
            if fd == master:
                try:
                    data = os.read(master, 65536)
                except OSError:
                    data = b''
                if not data:
                    _, status = os.waitpid(pid, 0)
                    sys.exit(os.waitstatus_to_exitcode(status))
                sys.stdout.buffer.write(data)
                sys.stdout.buffer.flush()
            else:
                data = os.read(fd, 4096)
                if data:
                    os.write(master, data)
    raise TimeoutError('built CLI did not exit within 35 seconds')
finally:
    try:
        os.kill(pid, 9)
    except ProcessLookupError:
        pass
    os.close(master)
