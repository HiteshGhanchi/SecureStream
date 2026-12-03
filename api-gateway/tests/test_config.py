import pytest
from pydantic import ValidationError

from app.core.config import Settings

INVALID_ORIGINS = [
    "*",
    "null",
    "http://app.example.com",
    "https://a.example/",
    "https://a.example/x",
    "https://a.example?x=1",
    "https://a.example#x",
    "https://u@a.example",
    "https://A.example",
    "ftp://a",
    "a.example",
    "https://",
    "https://a.example:99999",
    "https://a.example:443",
    "http://localhost:80",
    "https://a.example:",
]
VALID_ORIGINS = [
    "http://localhost:5173",
    "http://127.0.0.1:8001",
    "http://[::1]:5173",
    "https://app.example.com",
    "https://app.example.com:8443",
]


@pytest.mark.parametrize("origin", INVALID_ORIGINS)
def test_inexact_cors_origins_are_refused(origin: str) -> None:
    with pytest.raises(ValidationError):
        Settings(cors_allowed_origins=[origin])


@pytest.mark.parametrize("origin", VALID_ORIGINS)
def test_exact_cors_origins_are_accepted(origin: str) -> None:
    assert Settings(cors_allowed_origins=[origin]).cors_allowed_origins == [origin]


def test_no_origins_means_no_browser_access() -> None:
    assert Settings(cors_allowed_origins=[]).cors_allowed_origins == []
