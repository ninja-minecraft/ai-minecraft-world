import getpass
import os
from pathlib import Path
import re
import sys


if not sys.stdin.isatty():
    sys.exit("Run this script in an interactive terminal so the key stays hidden.")

key = getpass.getpass("Anthropic API key (hidden): ").strip()
if not re.fullmatch(r"[A-Za-z0-9_-]+", key):
    sys.exit("Invalid or empty API key; nothing was saved.")

directory = Path.home() / ".config" / "ai-minecraft-world"
directory.mkdir(mode=0o700, parents=True, exist_ok=True)
directory.chmod(0o700)
destination = directory / "anthropic.env"
descriptor = os.open(destination, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o600)
with os.fdopen(descriptor, "w") as stream:
    os.fchmod(stream.fileno(), 0o600)
    stream.write(f"ANTHROPIC_API_KEY={key}\n")
print("API key saved privately on Ubuntu.")
