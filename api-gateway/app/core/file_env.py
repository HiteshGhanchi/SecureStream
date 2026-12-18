"""Secrets as files: `NAME_FILE=/run/secrets/x` sets `NAME` to the file's content.

The same convention as the Docker official images. Called before settings are read, so the
production stack never puts a secret value in the container environment. Error messages name
the variable and the path, never the value.
"""

import os
from collections.abc import Iterable, MutableMapping

SUFFIX = "_FILE"


class FileEnvError(RuntimeError):
    pass


def apply_file_env(
    environ: MutableMapping[str, str] | None = None, names: Iterable[str] | None = None
) -> list[str]:
    """Resolve `X_FILE` variables into `X`. Returns the names that were set.

    With `names`, only those variables are resolved: an unrelated `*_FILE` variable (such as
    `SSL_CERT_FILE`) is left alone. Without it, every `*_FILE` variable is (used by the tests).
    """
    env = os.environ if environ is None else environ
    allowed = None if names is None else set(names)
    resolved: list[str] = []
    for key in sorted(k for k in env if k.endswith(SUFFIX) and len(k) > len(SUFFIX)):
        name = key[: -len(SUFFIX)]
        if allowed is not None and name not in allowed:
            continue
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
        if not value:
            raise FileEnvError(f"{key}: {path} is empty")
        env[name] = value
        resolved.append(name)
    return resolved
