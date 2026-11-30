"""Re-wrap every stored secret's data key with the active key-encryption key (KEK).

Rotation:
1. Add the new KEK to SECRETS_KEKS under a new id, keep the old one, set SECRETS_ACTIVE_KEK to the
   new id, and restart auth. New secrets use the new KEK; old ones still decrypt with the old.
2. Run `python rotate_secrets.py`. It re-wraps each data key (the secrets are not re-encrypted).
3. When it reports nothing left on the old id, remove the old KEK from SECRETS_KEKS.
"""

import asyncio
import json
from collections import Counter

from sqlalchemy import select

from app.core.db import async_session_factory, engine
from app.core.secrets_box import get_box, oidc_secret_context
from app.models.db_models import Company


async def rotate() -> None:
    box = get_box()
    rewrapped = 0
    async with async_session_factory() as session:
        result = await session.execute(select(Company).where(Company.oidc_client_secret_enc.is_not(None)))
        for company in result.scalars():
            enc = company.oidc_client_secret_enc
            if enc and box.needs_rewrap(enc):
                company.oidc_client_secret_enc = box.rewrap(enc, oidc_secret_context(company.id))
                rewrapped += 1
        await session.commit()
        stored = await session.execute(
            select(Company.oidc_client_secret_enc).where(Company.oidc_client_secret_enc.is_not(None))
        )
        remaining = Counter(json.loads(enc)["kid"] for enc in stored.scalars() if enc)
    await engine.dispose()
    print(f"Re-wrapped {rewrapped} secret(s) with {box.active_kid}.")
    print(f"Secrets per key id now: {dict(remaining)}")


if __name__ == "__main__":
    asyncio.run(rotate())
