"""Secrets as files: `NAME_FILE` sets `NAME` before settings are read (F13)."""

import pytest

from app.core.config import Settings
from app.core.file_env import FileEnvError, apply_file_env


def test_a_file_variable_sets_the_plain_variable(tmp_path):
    secret = tmp_path / "db"
    secret.write_text("postgresql+asyncpg://u:p@db/x\n")
    env = {"DATABASE_URL_FILE": str(secret)}
    assert apply_file_env(env) == ["DATABASE_URL"]
    assert env["DATABASE_URL"] == "postgresql+asyncpg://u:p@db/x"


def test_only_one_trailing_newline_is_removed(tmp_path):
    secret = tmp_path / "pem"
    secret.write_text("line1\nline2\n\n")
    env = {"KEY_FILE": str(secret)}
    apply_file_env(env)
    assert env["KEY"] == "line1\nline2\n"


def test_setting_both_forms_is_refused(tmp_path):
    secret = tmp_path / "s"
    secret.write_text("from-file")
    with pytest.raises(FileEnvError, match="both TOKEN and TOKEN_FILE"):
        apply_file_env({"TOKEN": "inline", "TOKEN_FILE": str(secret)})


def test_an_unreadable_file_names_the_variable_and_not_a_value(tmp_path):
    missing = tmp_path / "missing"
    with pytest.raises(FileEnvError) as info:
        apply_file_env({"PADDLE_WEBHOOK_SECRET_FILE": str(missing)})
    assert "PADDLE_WEBHOOK_SECRET_FILE" in str(info.value)


def test_an_empty_file_variable_is_ignored():
    env = {"X_FILE": ""}
    assert apply_file_env(env) == []
    assert "X" not in env


def test_a_json_secret_from_a_file_still_parses(tmp_path, monkeypatch):
    keks = tmp_path / "keks"
    keks.write_text('{"prod-1": "0123456789abcdef0123456789abcdef"}\n')
    env = {"SECRETS_KEKS_FILE": str(keks)}
    apply_file_env(env)
    monkeypatch.setenv("SECRETS_KEKS", env["SECRETS_KEKS"])
    settings = Settings(  # type: ignore[call-arg]
        _env_file=None,
        database_url="postgresql+asyncpg://u:p@localhost/x",
        jwt_private_key_path="unused.pem",
        oidc_redirect_base_url="http://localhost:8001",
        secrets_active_kek="prod-1",
        paddle_webhook_secret="test-secret-not-real-0123456789abcdef",
        billing_provider="fake",
    )
    assert settings.secrets_keks == {"prod-1": "0123456789abcdef0123456789abcdef"}


def test_only_the_named_variables_are_read(tmp_path):
    ca = tmp_path / "ca.pem"
    ca.write_text("not a secret")
    env = {"SSL_CERT_FILE": str(ca)}
    assert apply_file_env(env, names=("DATABASE_URL",)) == []
    assert "SSL_CERT" not in env


def test_an_empty_secret_file_is_refused(tmp_path):
    empty = tmp_path / "empty"
    empty.write_text("\n")
    with pytest.raises(FileEnvError, match="DATABASE_URL_FILE.*is empty"):
        apply_file_env({"DATABASE_URL_FILE": str(empty)})
