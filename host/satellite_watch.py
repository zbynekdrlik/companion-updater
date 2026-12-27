#!/usr/bin/env python3
"""Bring Companion Satellite PCs back when Satellite gives up after an outage.

companion-updater#9 (upstream: bitfocus/companion-satellite#343): after a network
outage Satellite on Windows can stay disconnected for good; its retry is armed
only by a socket event that never comes. Its REST API still answers. This runs on
the Companion host: when a Satellite says it is disconnected for STUCK_AFTER
seconds while Companion accepts connections, it makes Satellite open a new one.

Satellite has no reconnect call, but it reconnects whenever a connection setting
changes. So the guard adds or removes a trailing slash on `wsAddress`: the URL
means the same, and in TCP mode it is not used at all. Host, port and protocol
are never changed. Remove this once upstream ships a fix.

Usage: satellite_watch.py HOST[:PORT]...
"""
import json
import socket
import sys
import time
import urllib.request

INTERVAL = 20
STUCK_AFTER = 120
HTTP_TIMEOUT = 5
SATELLITE_PORT = 9999
COMPANION = ("127.0.0.1", 16622)


def log(text):
    print(text, flush=True)


def request(host, path, body=None):
    if ":" not in host:
        host = f"{host}:{SATELLITE_PORT}"
    data = None if body is None else json.dumps(body).encode()
    req = urllib.request.Request(
        f"http://{host}{path}", data=data, headers={"Content-Type": "application/json"}
    )
    with urllib.request.urlopen(req, timeout=HTTP_TIMEOUT) as answer:
        return json.load(answer)


def companion_accepts(address=COMPANION):
    try:
        with socket.create_connection(address, timeout=HTTP_TIMEOUT):
            return True
    except OSError:
        return False


def force_reconnect(host):
    config = request(host, "/api/config")
    old = config["wsAddress"]
    new = old[:-1] if old.endswith("/") else old + "/"
    # Satellite refuses a config without the port, so the current one goes along.
    answer = request(host, "/api/config", {"port": config["port"], "wsAddress": new})
    if answer.get("wsAddress") != new:
        raise ValueError(f"Satellite kept wsAddress {answer.get('wsAddress')!r}")


class Watch:
    """The state of one Satellite; check() is one look at it."""

    def __init__(self, host, companion=COMPANION):
        self.host = host
        self.companion = companion
        self.state = None
        self.since = None

    def check(self, now):
        try:
            connected = request(self.host, "/api/connected")
            if not isinstance(connected, bool):
                raise ValueError(f"unexpected answer {connected!r}")
            state = "connected" if connected else "disconnected"
            detail = ""
        except (OSError, ValueError) as error:
            state = "not answering"
            detail = f" (PC off, or Satellite not running: {error})"
        if state != self.state:
            log(f"{self.host}: {state}{detail}")
            self.state = state
            self.since = now
        if state != "disconnected" or now - self.since < STUCK_AFTER:
            return
        if not companion_accepts(self.companion):
            # Companion is down: Satellite cannot be blamed, count from its return.
            self.since = now
            return
        self.since = now  # the next attempt only after another STUCK_AFTER
        log(f"{self.host}: disconnected for {STUCK_AFTER} s, forcing a reconnect")
        try:
            force_reconnect(self.host)
        except (OSError, ValueError, KeyError) as error:
            log(f"{self.host}: forcing a reconnect failed: {error!r}")


def main(hosts):
    if not hosts:
        print(__doc__, file=sys.stderr)
        return 2
    watches = [Watch(host) for host in hosts]
    while True:
        for watch in watches:
            watch.check(time.monotonic())
        time.sleep(INTERVAL)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
