"""Tests for how ``wasm/build.py`` picks the packages micropip installs in the browser."""

import importlib.util
import tomllib
from pathlib import Path

import pytest
from packaging.version import Version

ROOT = Path(__file__).resolve().parents[2]

# Load by path: a module named "build" could clash with the PyPI package of the same name.
_spec = importlib.util.spec_from_file_location("wasm_build", ROOT / "wasm" / "build.py")
build = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(build)

PYPI = {"registry": "https://pypi.org/simple"}


def lock(**sources):
    """A minimal parsed uv.lock with every browser package, from PyPI unless given a source."""
    packages = [
        {"name": name, "version": "1.0", "source": sources.get(name.replace("-", "_"), PYPI)}
        for name in build.BROWSER_PACKAGES
    ]
    return {"package": [*packages, {"name": "psycopg", "version": "3.0", "source": PYPI}]}


def test_pypi_packages_are_pinned():
    pins, sources = build.browser_requirements(lock())
    assert pins == [
        "django==1.0",
        "django-filter==1.0",
        "djangorestframework==1.0",
        "drf-spectacular==1.0",
    ]
    assert sources == []


def test_url_source_is_built():
    url = "https://github.com/someone/django-rest-framework/archive/abc123.zip"
    pins, sources = build.browser_requirements(lock(djangorestframework={"url": url}))
    assert "djangorestframework==1.0" not in pins
    assert sources == [f"djangorestframework @ {url}"]


def test_git_source_is_built():
    git = "https://github.com/someone/django-rest-framework?rev=bs5#0123abcd"
    _, sources = build.browser_requirements(lock(djangorestframework={"git": git}))
    assert sources == ["djangorestframework @ git+https://github.com/someone/django-rest-framework@0123abcd"]


def test_local_source_is_built():
    _, sources = build.browser_requirements(lock(djangorestframework={"directory": "../django-rest-framework"}))
    assert sources == [f"djangorestframework @ {(ROOT.parent / 'django-rest-framework').as_uri()}"]


def test_missing_package():
    parsed = lock()
    parsed["package"] = [p for p in parsed["package"] if p["name"] != "drf-spectacular"]
    with pytest.raises(SystemExit, match="drf-spectacular"):
        build.browser_requirements(parsed)


def test_project_lock_file():
    """The project's own uv.lock parses, and its pins agree with pyproject.toml where it pins a version."""
    parsed = tomllib.loads((ROOT / "uv.lock").read_text())
    pins, sources = build.browser_requirements(parsed)
    assert len(pins) + len(sources) == len(build.BROWSER_PACKAGES)
    dependencies = tomllib.loads((ROOT / "pyproject.toml").read_text())["project"]["dependencies"]
    declared = dict(dep.partition("==")[::2] for dep in dependencies if "==" in dep)
    for pin in pins:
        name, version = pin.split("==")
        if name in declared:
            assert Version(version) == Version(declared[name]), (pin, declared[name])
