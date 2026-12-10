"""Build the in-browser (Pyodide) version of the playground as a static site.

Usage: ``uv run python wasm/build.py _site``

The output directory can be published as-is to GitHub Pages, at the site root or in any
sub-directory (PR previews live under ``pr-preview/pr-<n>/``): every URL is relative.
"""

import hashlib
import json
import os
import shutil
import subprocess
import sys
import tomllib
import zipfile
from pathlib import Path

PYODIDE_VERSION = "314.0.8"

# Pure-Python packages installed with micropip at runtime, at the versions locked in uv.lock.
# Their compiled dependencies (PyYAML, rpds-py...) come pre-built with Pyodide.
# psycopg, granian and whitenoise are only needed by the server deployment.
BROWSER_PACKAGES = {"django", "djangorestframework", "django-filter", "drf-spectacular"}
# Not a project dependency on Linux, but Pyodide has no system time zone database.
EXTRA_REQUIREMENTS = ["tzdata"]

ROOT = Path(__file__).resolve().parent.parent
WASM_DIR = ROOT / "wasm"


def main(out: Path) -> None:
    if out.exists():
        shutil.rmtree(out)
    out.mkdir(parents=True)

    env = {
        **os.environ,
        "DJANGO_SETTINGS_MODULE": "drf_playground.settings_wasm",
        "WASM_DB_PATH": str(out / "db.sqlite3"),
        "WASM_STATIC_ROOT": str(out / "static"),
    }
    manage = [sys.executable, "manage.py"]
    for command in (["migrate", "--noinput"], ["seed_data"], ["collectstatic", "--noinput"]):
        subprocess.run([*manage, *command], cwd=ROOT, env=env, check=True)  # noqa: S603

    db_name = _hashed(out / "db.sqlite3")
    app_name = _hashed(_zip_app(out / "app.zip"))

    for path in (WASM_DIR / "site").iterdir():
        shutil.copy(path, out / path.name)
    # Stop GitHub Pages from running Jekyll, which skips files starting with "_".
    (out / ".nojekyll").touch()

    build_info = {
        "pyodide": f"https://cdn.jsdelivr.net/pyodide/v{PYODIDE_VERSION}/full/",
        "requirements": _requirements(out),
        "app": app_name,
        "db": db_name,
        "commit": os.getenv("GITHUB_SHA", "local")[:7],
    }
    (out / "build-info.json").write_text(json.dumps(build_info, indent=2))
    print(json.dumps(build_info, indent=2))


def _zip_app(path: Path) -> Path:
    """Zip the Django project (minus tests) plus the WSGI bridge, to unpack into Pyodide's filesystem."""
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as archive:
        for file in sorted((ROOT / "drf_playground").rglob("*.py")):
            relative = file.relative_to(ROOT)
            if "tests" not in relative.parts:
                archive.write(file, relative)
        archive.write(WASM_DIR / "wasm_bridge.py", "wasm_bridge.py")
    return path


def _hashed(path: Path) -> str:
    """Rename a file with a content hash, so a new deploy never serves a stale cached copy."""
    digest = hashlib.sha256(path.read_bytes()).hexdigest()[:12]
    target = path.with_name(f"{path.stem}-{digest}{path.suffix}")
    path.rename(target)
    return target.name


def _requirements(out: Path) -> list[str]:
    """What micropip installs: the browser packages, exactly as the server version gets them from uv.lock.

    Packages from PyPI are pinned to their locked version. Packages from anywhere else (a URL, git or a local
    path, from ``[tool.uv] sources``) are built into wheels shipped with the site, as micropip only installs
    wheels. Those come first, so that micropip doesn't fetch the same package from PyPI as a dependency.
    """
    pins, sources = browser_requirements(tomllib.loads((ROOT / "uv.lock").read_text()))
    wheels = [_build_wheel(source, out) for source in sources]
    return wheels + pins + EXTRA_REQUIREMENTS


def browser_requirements(lock: dict) -> tuple[list[str], list[str]]:
    """Split the browser packages of a parsed uv.lock into PyPI pins and requirements to build as wheels."""
    pins, sources = [], []
    for name in sorted(BROWSER_PACKAGES):
        packages = [package for package in lock["package"] if package["name"] == name]
        if len(packages) != 1:
            raise SystemExit(f"Expected one {name!r} package in uv.lock, found {len(packages)}")
        package = packages[0]
        source = package["source"]
        if "registry" in source:
            pins.append(f"{name}=={package['version']}")
        elif "url" in source:
            sources.append(f"{name} @ {source['url']}")
        elif "git" in source:
            # uv locks "https://host/repo?rev=...#<commit>", pip wants "git+https://host/repo@<commit>".
            url, _, commit = source["git"].partition("#")
            sources.append(f"{name} @ git+{url.partition('?')[0]}@{commit}")
        elif local := source.get("path") or source.get("directory") or source.get("editable"):
            sources.append(f"{name} @ {(ROOT / local).resolve().as_uri()}")
        else:
            raise SystemExit(f"Unsupported source for {name!r} in uv.lock: {source}")
    return pins, sources


def _build_wheel(requirement: str, out: Path) -> str:
    """Build a wheel into ``<out>/wheels/<hash>/`` and return its path relative to the site."""
    build_dir = out / "wheels" / "build"
    command = ["uv", "tool", "run", "--from", "pip", "pip", "wheel", "--no-deps", "--wheel-dir", build_dir]
    subprocess.run([*command, requirement], check=True)  # noqa: S603
    (wheel,) = build_dir.glob("*.whl")
    # The wheel keeps its file name, which micropip parses, in a directory named after its content hash.
    target = out / "wheels" / hashlib.sha256(wheel.read_bytes()).hexdigest()[:12] / wheel.name
    target.parent.mkdir()
    wheel.rename(target)
    build_dir.rmdir()
    return target.relative_to(out).as_posix()


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit("Usage: python wasm/build.py <output-dir>")
    main(Path(sys.argv[1]).resolve())
