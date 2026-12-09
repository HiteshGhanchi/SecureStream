"""Secrets as files: `NAME_FILE=/run/secrets/x` sets `NAME` to the file's content.

The same convention as the Docker official images. Called before settings are read, so the
production stack never puts a secret value in the container environment. Error messages name
the variable and the path, never the value.
"""

import os
from collections.abc import MutableMapping

SUFFIX = "_FILE"


class FileEnvError(RuntimeError):
    pass


def apply_file_env(environ: MutableMapping[str, str] | None = None) -> list[str]:
    """Resolve every `X_FILE` variable into `X`. Returns the names that were set."""
    env = os.environ if environ is None else environ
    resolved: list[str] = []
    for key in sorted(k for k in env if k.endswith(SUFFIX) and len(k) > len(SUFFIX)):
        name = key[: -len(SUFFIX)]
        path = env[key]
        if not path:
            continue
        if env.get(name):
            raise FileEnvError(f"both {name} and {key} are set; use one")
        try:
            with open(path, encoding="utf-8") as fh:
                value = fh.read()
        except OSError as exc:
            raise FileEnvError(f"{key}: cannot read {path} ({exc.strerror})") from None
        if value.endswith("\n"):
            value = value[:-1]
            if value.endswith("\r"):
                value = value[:-1]
        env[name] = value
        resolved.append(name)
    return resolved
