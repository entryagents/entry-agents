import {
  MAX_WORKSPACE_DOWNLOAD_BYTES,
  MAX_WORKSPACE_PREVIEW_BYTES,
} from "../workspace-file-access.ts";

/**
 * Fixed guest helper for the user-facing workspace file endpoint only. Keep
 * pathname resolution and I/O in one Linux process; never return a pathname
 * for a subsequent provider upload/download. No shell, no environment tokens.
 *
 * The file descriptor is the authority for this operation. Linux openat2
 * confines path resolution atomically, disallowing links and nested mounts.
 * A descriptor-only regular-file check precedes opening the file for I/O.
 * This does not defend against a compromised guest kernel or interpreter.
 */
export const WORKSPACE_FILE_HELPER = String.raw`
import ctypes
import errno
import os
import platform
import posixpath
import stat
import struct
import sys

MISSING = 10
UNSAFE = 11
TOO_LARGE = 12
UNSUPPORTED = 13
IO = 14
PROTOCOL = 15
MAGIC = b"ENTRYFS1"
READ_CAP = ${MAX_WORKSPACE_DOWNLOAD_BYTES}
WRITE_CAP = ${MAX_WORKSPACE_PREVIEW_BYTES}

class Rejected(Exception):
    def __init__(self, code):
        self.code = code

class OpenHow(ctypes.Structure):
    _fields_ = [("flags", ctypes.c_uint64), ("mode", ctypes.c_uint64), ("resolve", ctypes.c_uint64)]

# Linux x86_64 and aarch64 share the openat2 syscall number. No legacy fallback.
def confined_open(directory, path, flags, mode=0, root=False):
    if sys.platform != "linux" or platform.machine() not in ("x86_64", "aarch64"):
        raise Rejected(UNSUPPORTED)
    libc = ctypes.CDLL(None, use_errno=True)
    libc.syscall.restype = ctypes.c_long
    # BENEATH | NO_MAGICLINKS | NO_SYMLINKS; NO_XDEV for descendants.
    resolve = 0x08 | 0x02 | 0x04 | (0 if root else 0x01)
    how = OpenHow(flags, mode, resolve)
    fd = libc.syscall(ctypes.c_long(437), ctypes.c_int(directory),
                      ctypes.c_char_p(os.fsencode(path)), ctypes.byref(how),
                      ctypes.c_size_t(ctypes.sizeof(how)))
    if fd < 0:
        code = ctypes.get_errno()
        if code in (errno.ENOSYS, errno.EINVAL, errno.E2BIG, errno.EPERM):
            raise Rejected(UNSUPPORTED)
        if code in (errno.ELOOP, errno.EXDEV, errno.ENOTDIR, errno.EAGAIN):
            raise Rejected(UNSAFE)
        raise OSError(code, "workspace file operation failed")
    return fd

def regular(fd):
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise Rejected(UNSAFE)
    return info

def reopen_regular(descriptor, flags):
    before = regular(descriptor)
    # This is a process-owned descriptor, not a workspace-controlled path.
    # Re-opening it avoids opening a device, FIFO or socket before type checks.
    try:
        io_fd = os.open("/proc/self/fd/%d" % descriptor, flags | os.O_CLOEXEC | os.O_NONBLOCK)
    except OSError as exc:
        if exc.errno in (errno.ENOENT, errno.ENOTDIR):
            raise Rejected(UNSUPPORTED)
        raise
    try:
        after = regular(io_fd)
        if (before.st_dev, before.st_ino) != (after.st_dev, after.st_ino):
            raise Rejected(UNSAFE)
        return io_fd
    except BaseException:
        os.close(io_fd)
        raise

def validate_paths(root, path):
    if not root.startswith("/") or root == "/" or posixpath.normpath(root) != root:
        raise Rejected(UNSUPPORTED)
    if len(os.fsencode(root)) > 4096 or "\x00" in root:
        raise Rejected(UNSUPPORTED)
    if not path or len(os.fsencode(path)) > 4096 or "\x00" in path:
        raise Rejected(UNSAFE)
    if any(part in ("", ".", "..") for part in path.split("/")):
        raise Rejected(UNSAFE)

def main():
    if len(sys.argv) != 5:
        raise Rejected(PROTOCOL)
    operation, root, path, amount_text = sys.argv[1:]
    validate_paths(root, path)
    amount = int(amount_text)
    if operation == "read":
        if not 0 <= amount <= READ_CAP:
            raise Rejected(PROTOCOL)
        payload = None
    elif operation == "write":
        if not 0 <= amount <= WRITE_CAP:
            raise Rejected(TOO_LARGE)
        # Receive every declared byte before opening or changing a file.
        payload = sys.stdin.buffer.read(amount + 1)
        if len(payload) != amount:
            raise Rejected(PROTOCOL)
    else:
        raise Rejected(PROTOCOL)

    if not hasattr(os, "O_PATH"):
        raise Rejected(UNSUPPORTED)
    slash = os.open("/", os.O_PATH | os.O_DIRECTORY | os.O_CLOEXEC)
    try:
        try:
            workspace = confined_open(slash, root[1:], os.O_PATH | os.O_DIRECTORY | os.O_CLOEXEC, root=True)
        except OSError:
            raise Rejected(UNSUPPORTED)
    finally:
        os.close(slash)
    try:
        existing = None
        try:
            existing = confined_open(workspace, path, os.O_PATH | os.O_CLOEXEC)
        except OSError as exc:
            if exc.errno != errno.ENOENT or operation != "write":
                raise
        if existing is None:
            # New file creation is exclusive and still kernel-confined.
            # Never create missing parent directories or retry a competing write.
            io_fd = confined_open(workspace, path,
                os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NONBLOCK | os.O_CLOEXEC, 0o644)
        else:
            try:
                io_fd = reopen_regular(existing, os.O_RDONLY if operation == "read" else os.O_WRONLY)
            finally:
                os.close(existing)
        try:
            info = regular(io_fd)
            if operation == "read":
                if info.st_size > amount:
                    raise Rejected(TOO_LARGE)
                parts = []
                total = 0
                while True:
                    chunk = os.read(io_fd, min(65536, amount + 1 - total))
                    if not chunk:
                        break
                    total += len(chunk)
                    if total > amount:
                        raise Rejected(TOO_LARGE)
                    parts.append(chunk)
                sys.stdout.buffer.write(MAGIC + struct.pack(">Q", total))
                for chunk in parts:
                    sys.stdout.buffer.write(chunk)
            else:
                # Preserve the selected regular inode, ownership and mode.
                # This is not an atomic content replacement on I/O failure.
                os.ftruncate(io_fd, 0)
                remaining = memoryview(payload)
                while remaining:
                    sent = os.write(io_fd, remaining)
                    if sent <= 0:
                        raise Rejected(IO)
                    remaining = remaining[sent:]
                os.fsync(io_fd)
                sys.stdout.buffer.write(MAGIC + struct.pack(">Q", amount))
            sys.stdout.buffer.flush()
        finally:
            os.close(io_fd)
    finally:
        os.close(workspace)

try:
    main()
except Rejected as exc:
    sys.exit(exc.code)
except OSError as exc:
    if exc.errno == errno.ENOENT:
        sys.exit(MISSING)
    if exc.errno in (errno.ELOOP, errno.EXDEV, errno.EISDIR, errno.ENOTDIR, errno.EEXIST, errno.EACCES):
        sys.exit(UNSAFE)
    sys.exit(IO)
except (ValueError, OverflowError):
    sys.exit(PROTOCOL)
except Exception:
    sys.exit(IO)
`;
