from app.routers.auth_router import decode_login_cookie, encode_login_cookie
from app.services.auth_service import LoginSecrets


def test_login_cookie_round_trip():
    login = LoginSecrets.generate(42)
    assert decode_login_cookie(encode_login_cookie(login)) == login


def test_login_cookie_rejects_missing_or_malformed_values():
    assert decode_login_cookie(None) is None
    assert decode_login_cookie("only-a-state:1") is None
    assert decode_login_cookie("a.b") is None
    assert decode_login_cookie("a..c") is None
    assert decode_login_cookie("a.b.c.d") is None
