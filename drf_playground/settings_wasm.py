"""Settings for running the playground in the browser, on Pyodide (Python compiled to WebAssembly).

Used to build the GitHub Pages site (``wasm/build.py``) and at runtime by ``wasm/wasm_bridge.py``.
The regular server deployment (``runserver``, Docker, Fly.io) keeps using ``settings.py``.
"""

import os

from django.urls import reverse_lazy

from .settings import *  # noqa: F403
from .settings import BASE_DIR, MIDDLEWARE, SPECTACULAR_SETTINGS

# A pre-seeded SQLite file, copied into Pyodide's in-memory filesystem when the page boots.
DATABASES = {
    "default": {
        "ENGINE": "django.db.backends.sqlite3",
        "NAME": os.getenv("WASM_DB_PATH", "/data/db.sqlite3"),
    }
}

# GitHub Pages serves the collected static files; the service worker sends those requests to the network.
MIDDLEWARE = [m for m in MIDDLEWARE if not m.startswith("whitenoise.")]
STATIC_ROOT = os.getenv("WASM_STATIC_ROOT", str(BASE_DIR / "staticfiles"))
STORAGES = {
    "default": {"BACKEND": "django.core.files.storage.FileSystemStorage"},
    "staticfiles": {"BACKEND": "django.contrib.staticfiles.storage.StaticFilesStorage"},
}

# The app is shown in an iframe of the page shell, on the same origin.
X_FRAME_OPTIONS = "SAMEORIGIN"

# The app is mounted under a per-tab prefix (``SCRIPT_NAME``), so these must be reversed rather than hardcoded.
LOGIN_REDIRECT_URL = reverse_lazy("api-root", kwargs={"version": "v1"})
LOGOUT_REDIRECT_URL = LOGIN_REDIRECT_URL

# PBKDF2 takes seconds per hash in WebAssembly, and Basic auth hashes on every request.
# Everything here is public demo data with published passwords, so a fast hasher is acceptable.
PASSWORD_HASHERS = ["django.contrib.auth.hashers.MD5PasswordHasher"]

# Make Swagger UI / Redoc "Try it out" requests include the mount prefix.
SPECTACULAR_SETTINGS = {
    **SPECTACULAR_SETTINGS,
    "POSTPROCESSING_HOOKS": [
        "drf_spectacular.hooks.postprocess_schema_enums",
        "drf_playground.apps.core.schema.add_script_prefix_server",
    ],
}
