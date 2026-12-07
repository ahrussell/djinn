# Unlocks (or, the first time, initializes) a Tinfoil persistent volume from
# inside the enclave. Node has no SOCK_SEQPACKET sockets, so volume.ts runs
# this. The key arrives on stdin as base64 and is never an argument.
#
#   python3 unlock-volume.py <mount-name> <u|i>
#
# Prints the control socket's answer: ok, rejected or failed.
import base64
import socket
import sys

name, operation = sys.argv[1], sys.argv[2]
if operation not in ("u", "i"):
    raise SystemExit("operation must be u or i")
key = base64.b64decode("".join(sys.stdin.read().split()), validate=True)
if len(key) < 16:
    raise SystemExit("the volume key must be at least 16 bytes")

with socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET) as connection:
    connection.settimeout(10)
    connection.connect(f"/run/tinfoil/volumes/{name}/control.sock")
    # Format byte 0x02: Argon2id.
    connection.sendall(b"\x02" + operation.encode() + key)
    # Formatting a blank disk can take minutes.
    connection.settimeout(None)
    print(connection.recv(64).decode("ascii", "replace"))
