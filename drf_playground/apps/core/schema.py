"""drf-spectacular hooks."""

from django.urls import get_script_prefix


def add_script_prefix_server(result, generator, request, public):
    """Add a ``servers`` entry when the app is mounted under a prefix (``SCRIPT_NAME``).

    Without it, OpenAPI clients such as Swagger UI resolve operation paths against the domain root.
    """
    prefix = get_script_prefix().rstrip("/")
    if prefix:
        result.setdefault("servers", [{"url": prefix}])
    return result
