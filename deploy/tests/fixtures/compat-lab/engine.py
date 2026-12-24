"""Loopback-only TensorFold wire fixture; real systemd manages its modes."""
import json
import signal
import sys
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

MODEL = sys.argv[1]
PORT = int(sys.argv[2]) if len(sys.argv) > 2 else 8080


def stop(*_):
    # Keep a real systemd transition pending while the other Hub requests one.
    time.sleep(5)
    raise SystemExit


signal.signal(signal.SIGTERM, stop)


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def reply(self, value):
        body = json.dumps(value).encode()
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == '/v1/models':
            self.reply({'object': 'list', 'data': [{'id': MODEL, 'object': 'model'}]})
        elif self.path == '/health':
            self.reply({'status': 'ok', 'service': 'tensorfold', 'backend': 'cuda', 'streams': {'prefilling': 0, 'decoding': 0}})
        elif self.path == '/metrics':
            self.send_response(200)
            self.send_header('Content-Type', 'text/plain')
            self.end_headers()
            self.wfile.write(b'tensorfold:requests_running 0\ntensorfold:requests_waiting 0\n')
        else:
            self.send_error(404)

    def do_POST(self):
        if self.path != '/v1/chat/completions':
            self.send_error(404)
            return
        self.rfile.read(int(self.headers.get('Content-Length', '0')))
        self.reply({'id': 'fixture-reply', 'object': 'chat.completion', 'model': MODEL,
                    'choices': [{'index': 0, 'finish_reason': 'stop', 'message': {'role': 'assistant', 'content': 'fixture'}}]})


ThreadingHTTPServer(('127.0.0.1', PORT), Handler).serve_forever()
