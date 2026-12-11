"""Relay a PTY over stdio for a command selected by the manager."""

import base64
import fcntl
import json
import os
import pty
import selectors
import signal
import struct
import sys
import termios


def resize(fd, cols, rows):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))


def main():
    directory, executable, *args = sys.argv[1:]
    fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    os.fchdir(fd)
    os.close(fd)
    pid, master = pty.fork()
    if pid == 0:
        os.execv(executable, [executable, *args])
    resize(master, 100, 28)

    def stop(_signum, _frame):
        raise SystemExit(0)

    signal.signal(signal.SIGTERM, stop)
    try:
        with selectors.DefaultSelector() as selector:
            selector.register(master, selectors.EVENT_READ)
            selector.register(sys.stdin.buffer, selectors.EVENT_READ)
            pending = b""
            while True:
                for key, _ in selector.select():
                    if key.fd == master:
                        try:
                            chunk = os.read(master, 8192)
                        except OSError:
                            return
                        if not chunk:
                            return
                        sys.stdout.buffer.write(chunk)
                        sys.stdout.buffer.flush()
                    else:
                        chunk = os.read(key.fd, 8192)
                        if not chunk:
                            return
                        pending += chunk
                        while b"\n" in pending:
                            line, pending = pending.split(b"\n", 1)
                            packet = json.loads(line)
                            if "input" in packet:
                                remaining = memoryview(base64.b64decode(packet["input"], validate=True))
                                while remaining:
                                    remaining = remaining[os.write(master, remaining):]
                            else:
                                resize(master, packet["cols"], packet["rows"])
    finally:
        os.close(master)
        try:
            os.killpg(pid, signal.SIGHUP)
        except ProcessLookupError:
            pass
        os.waitpid(pid, 0)


if __name__ == "__main__":
    main()
