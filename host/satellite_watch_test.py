#!/usr/bin/env python3
"""Tests for host/satellite_watch.py (run: python3 host/satellite_watch_test.py).

Satellite is a small HTTP server here that behaves like the real one (v3.4.0 and
v3.9.1 source): it reconnects only when a connection setting really changes, and
refuses a config without a port.
"""
import contextlib
import io
import json
import socket
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer

import satellite_watch as sw


class Satellite(HTTPServer):
    def __init__(self):
        super().__init__(("127.0.0.1", 0), Handler)
        self.connected = True
        self.reconnects = 0
        self.config = {"protocol": "tcp", "host": "companion.lan", "port": 16622,
                       "wsAddress": "ws://127.0.0.1:16623"}
        self.heals = True
        threading.Thread(target=self.serve_forever, daemon=True).start()

    @property
    def host(self):
        return f"127.0.0.1:{self.server_port}"

    def stop(self):
        self.shutdown()
        self.server_close()


class Handler(BaseHTTPRequestHandler):
    def reply(self, value, code=200):
        body = json.dumps(value).encode()
        self.send_response(code)
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        self.reply({"/api/connected": self.server.connected, "/api/config": self.server.config}[self.path])

    def do_POST(self):
        sent = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if "port" not in sent:
            self.reply("Invalid port", 400)
            return
        new = {**self.server.config, **sent}
        if new != self.server.config:
            self.server.config = new
            self.server.reconnects += 1
            self.server.connected = self.server.heals
        self.reply(new)

    def log_message(self, *args):
        pass


class WatchTest(unittest.TestCase):
    def setUp(self):
        self.satellite = Satellite()
        self.addCleanup(self.satellite.stop)
        self.companion = socket.create_server(("127.0.0.1", 0))
        self.addCleanup(self.companion.close)
        self.watch = sw.Watch(self.satellite.host, self.companion.getsockname())
        self.out = io.StringIO()

    def look(self, *times):
        with contextlib.redirect_stdout(self.out):
            for now in times:
                self.watch.check(now)

    def test_connected_is_left_alone(self):
        self.look(0, 200, 400)
        self.assertEqual(self.satellite.reconnects, 0)
        self.assertEqual(self.out.getvalue().count("\n"), 1)

    def test_stuck_is_reconnected_after_two_minutes_not_before(self):
        self.satellite.connected = False
        self.look(0, 119)
        self.assertEqual(self.satellite.reconnects, 0)
        self.look(120, 140)
        self.assertEqual(self.satellite.reconnects, 1)
        self.assertTrue(self.satellite.connected)
        self.assertTrue(self.out.getvalue().endswith(": connected\n"))

    def test_real_connection_settings_stay(self):
        before = dict(self.satellite.config)
        self.satellite.connected = False
        self.look(0, 120)
        after = dict(self.satellite.config)
        self.assertEqual(after.pop("wsAddress"), before.pop("wsAddress") + "/")
        self.assertEqual(after, before)

    def test_repeats_every_two_minutes_and_each_time_really_changes(self):
        self.satellite.heals = self.satellite.connected = False
        self.look(0, 120, 140, 239)
        self.assertEqual(self.satellite.reconnects, 1)
        self.look(240)
        self.assertEqual(self.satellite.reconnects, 2)
        self.assertEqual(self.satellite.config["wsAddress"], "ws://127.0.0.1:16623")

    def test_short_drop_starts_the_count_again(self):
        self.satellite.connected = False
        self.look(0, 100)
        self.satellite.connected = True
        self.look(110)
        self.satellite.connected = False
        self.look(115, 200)
        self.assertEqual(self.satellite.reconnects, 0)

    def test_companion_down_means_no_reconnect(self):
        self.companion.close()
        self.satellite.connected = False
        self.look(0, 120, 240)
        self.assertEqual(self.satellite.reconnects, 0)

    def test_pc_off_is_logged_once_and_survived(self):
        self.satellite.stop()
        self.look(0, 120, 240)
        self.assertEqual(self.out.getvalue().count("not answering"), 1)
        self.assertEqual(self.out.getvalue().count("\n"), 1)


if __name__ == "__main__":
    unittest.main()
