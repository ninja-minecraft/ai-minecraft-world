#!/usr/bin/python3
import subprocess
import sys

from camera_network import wait_for_network


def main() -> int:
    if len(sys.argv) < 2:
        raise ValueError("A camera launcher command is required.")

    wait_for_network()
    return subprocess.call(sys.argv[1:])


if __name__ == "__main__":
    sys.exit(main())
