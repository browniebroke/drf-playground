"""Minimal WSGI bridge used to run Django inside a Pyodide web worker.

``worker.js`` calls :func:`handle` once per HTTP request intercepted by the service worker.
Requests are handled synchronously through Django's WSGI handler: ASGI would need threads,
which Pyodide doesn't have.

Cookies are kept in a jar here rather than in the browser, because responses built by a
service worker cannot set cookies. The jar is per tab and is lost on reload.
"""

import io
import os
import sys
from http.cookies import SimpleCookie

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "drf_playground.settings_wasm")
# Pyodide's event loop (WebLoop) is always reported as running, so Django would refuse every database query
# with SynchronousOnlyOperation. Everything runs on a single thread here, so the check guards nothing.
os.environ.setdefault("DJANGO_ALLOW_ASYNC_UNSAFE", "true")

import django

django.setup()

from django.core.handlers.wsgi import WSGIHandler  # noqa: E402
from django.db import connections  # noqa: E402

application = WSGIHandler()
cookie_jar: dict[str, str] = {}


def handle(method, script_name, path, query, headers, body, scheme, host):
    """Run one request through Django and return ``(status, headers, body)``.

    ``headers`` is a list of ``[name, value]`` pairs. ``body`` is ``bytes``, ``None``, or, when called
    from JavaScript, a proxy of a ``Uint8Array``.
    ``Set-Cookie`` headers are consumed by the jar and not returned.
    """
    if hasattr(body, "to_bytes"):  # pyodide.ffi.JsBuffer
        body = body.to_bytes()
    body = bytes(body or b"")
    server_name, _, server_port = host.partition(":")
    environ = {
        "REQUEST_METHOD": method,
        "SCRIPT_NAME": script_name,
        "PATH_INFO": path,
        "QUERY_STRING": query,
        "SERVER_NAME": server_name,
        "SERVER_PORT": server_port or ("443" if scheme == "https" else "80"),
        "SERVER_PROTOCOL": "HTTP/1.1",
        "CONTENT_LENGTH": str(len(body)),
        "HTTP_HOST": host,
        "wsgi.version": (1, 0),
        "wsgi.url_scheme": scheme,
        "wsgi.input": io.BytesIO(body),
        "wsgi.errors": sys.stderr,
        "wsgi.multithread": False,
        "wsgi.multiprocess": False,
        "wsgi.run_once": False,
    }
    for name, value in headers:
        key = name.upper().replace("-", "_")
        if key == "CONTENT_TYPE":
            environ["CONTENT_TYPE"] = value
        elif key not in ("CONTENT_LENGTH", "COOKIE", "HOST"):
            environ[f"HTTP_{key}"] = value
    if cookie_jar:
        environ["HTTP_COOKIE"] = "; ".join(f"{name}={value}" for name, value in cookie_jar.items())

    chunks: list[bytes] = []
    response: dict = {}

    def start_response(status, response_headers, exc_info=None):
        response["status"] = int(status.split(" ", 1)[0])
        response["headers"] = response_headers
        return chunks.append

    result = application(environ, start_response)
    try:
        chunks.extend(result)
    finally:
        if hasattr(result, "close"):
            result.close()

    out_headers = []
    for name, value in response["headers"]:
        if name.lower() == "set-cookie":
            _store_cookie(value)
        else:
            out_headers.append([name, value])
    return response["status"], out_headers, b"".join(chunks)


def reset():
    """Forget the session and close DB connections, so the database file can be swapped out."""
    cookie_jar.clear()
    connections.close_all()


def _store_cookie(header: str) -> None:
    parsed = SimpleCookie()
    parsed.load(header)
    for name, morsel in parsed.items():
        # ``HttpResponse.delete_cookie()`` sets max-age=0 and an expiry in 1970.
        if morsel["max-age"] == "0" or "1970" in morsel["expires"]:
            cookie_jar.pop(name, None)
        else:
            cookie_jar[name] = morsel.coded_value
