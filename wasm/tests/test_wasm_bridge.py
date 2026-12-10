"""Exercise the WSGI bridge on CPython, the way ``worker.js`` drives it in the browser."""

import json
import re
import sys
from pathlib import Path

import pytest
from django.contrib.auth import get_user_model
from django.utils.module_loading import import_string
from drf_spectacular.settings import spectacular_settings

sys.path.insert(0, str(Path(__file__).parent.parent))

import wasm_bridge

from drf_playground import settings_wasm

PREFIX = "/drf-playground/pr-preview/pr-7/app/abc123"
HOST = "browniebroke.github.io"


def request(method, path, query="", headers=(), body=None):
    headers = [["referer", f"https://{HOST}{PREFIX}{path}"], *headers]
    status, response_headers, content = wasm_bridge.handle(method, PREFIX, path, query, headers, body, "https", HOST)
    return status, dict(response_headers), content.decode()


@pytest.fixture(autouse=True)
def _wasm_settings(settings):
    """Apply the browser-specific overrides on top of the test settings (keeping the test database)."""
    for name in ("MIDDLEWARE", "STORAGES", "LOGIN_REDIRECT_URL", "LOGOUT_REDIRECT_URL", "PASSWORD_HASHERS"):
        setattr(settings, name, getattr(settings_wasm, name))


@pytest.fixture(autouse=True)
def _fresh_jar():
    wasm_bridge.cookie_jar.clear()
    yield
    wasm_bridge.cookie_jar.clear()


@pytest.mark.django_db(transaction=True)
def test_links_include_mount_prefix():
    status, headers, content = request("GET", "/api/v1/", headers=[["accept", "application/json"]])
    assert status == 200
    assert headers["Content-Type"] == "application/json"
    assert f'"https://{HOST}{PREFIX}/api/v1/books/"' in content


@pytest.mark.django_db(transaction=True)
def test_static_urls_include_mount_prefix():
    _, _, content = request("GET", "/api/v1/", headers=[["accept", "text/html"]])
    assert f'href="{PREFIX}/static/rest_framework/' in content


@pytest.mark.django_db(transaction=True)
def test_session_login_through_cookie_jar():
    get_user_model().objects.create_user("reader", password="password")

    status, _, content = request("GET", "/api-auth/login/")
    assert status == 200
    assert "csrftoken" in wasm_bridge.cookie_jar
    token = re.search(r'name="csrfmiddlewaretoken" value="([^"]+)"', content).group(1)

    body = f"csrfmiddlewaretoken={token}&username=reader&password=password&next={PREFIX}/api/v1/whoami/".encode()
    status, headers, _ = request(
        "POST",
        "/api-auth/login/",
        headers=[["content-type", "application/x-www-form-urlencoded"], ["origin", f"https://{HOST}"]],
        body=body,
    )
    assert status == 302, "login rejected (CSRF?)"
    assert headers["Location"] == f"{PREFIX}/api/v1/whoami/"
    assert "Set-Cookie" not in headers
    assert "sessionid" in wasm_bridge.cookie_jar

    status, _, content = request("GET", "/api/v1/whoami/", headers=[["accept", "application/json"]])
    assert status == 200
    assert '"username":"reader"' in content

    wasm_bridge.reset()
    status, _, _ = request("GET", "/api/v1/whoami/", headers=[["accept", "application/json"]])
    assert status in (401, 403)


@pytest.mark.django_db(transaction=True)
def test_login_redirect_without_next_includes_prefix():
    get_user_model().objects.create_user("reader", password="password")
    _, _, content = request("GET", "/api-auth/login/")
    token = re.search(r'name="csrfmiddlewaretoken" value="([^"]+)"', content).group(1)
    status, headers, _ = request(
        "POST",
        "/api-auth/login/",
        headers=[["content-type", "application/x-www-form-urlencoded"]],
        body=f"csrfmiddlewaretoken={token}&username=reader&password=password".encode(),
    )
    assert status == 302
    assert headers["Location"] == f"{PREFIX}/api/v1/"


@pytest.mark.django_db(transaction=True)
def test_schema_servers_include_prefix(monkeypatch):
    # drf-spectacular caches its settings, so patch the resolved hooks rather than Django settings.
    hooks = [import_string(path) for path in settings_wasm.SPECTACULAR_SETTINGS["POSTPROCESSING_HOOKS"]]
    monkeypatch.setattr(spectacular_settings, "POSTPROCESSING_HOOKS", hooks)
    status, _, content = request("GET", "/api/v1/schema/", query="format=json")
    assert status == 200
    assert json.loads(content)["servers"] == [{"url": PREFIX}]
