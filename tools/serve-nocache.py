# Локальный сервер MiniNews без кеширования (для разработки/тестов).
# Запуск: python tools/serve-nocache.py  (порт 8642, корень = папка проекта)
# Порт можно переопределить: PORT=8643 python tools/serve-nocache.py
import http.server
import os

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


class NoCacheHandler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=ROOT, **kwargs)

    def end_headers(self):
        self.send_header("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0")
        self.send_header("Pragma", "no-cache")
        self.send_header("Expires", "0")
        super().end_headers()


if __name__ == "__main__":
    port = int(os.environ.get("PORT", "8642"))
    server = http.server.ThreadingHTTPServer(("0.0.0.0", port), NoCacheHandler)
    print("Serving MiniNews (no-cache) on http://localhost:" + str(port))
    server.serve_forever()
