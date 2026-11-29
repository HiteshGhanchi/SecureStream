"""add oidc identity to users

Revision ID: 3f1c2a9d7b10
Revises: e8537b782cc5
Create Date: 2026-11-29 10:00:00.000000

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


# revision identifiers, used by Alembic.
revision: str = '3f1c2a9d7b10'
down_revision: Union[str, Sequence[str], None] = 'e8537b782cc5'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    """Upgrade schema."""
    op.add_column('users', sa.Column('oidc_issuer', sa.String(length=512), nullable=True))
    op.add_column('users', sa.Column('oidc_subject', sa.String(length=255), nullable=True))
    op.create_unique_constraint('uq_user_oidc_identity', 'users', ['company_id', 'oidc_issuer', 'oidc_subject'])


def downgrade() -> None:
    """Downgrade schema."""
    op.drop_constraint('uq_user_oidc_identity', 'users', type_='unique')
    op.drop_column('users', 'oidc_subject')
    op.drop_column('users', 'oidc_issuer')
