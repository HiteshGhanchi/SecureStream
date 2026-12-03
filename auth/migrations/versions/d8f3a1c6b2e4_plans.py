"""plans and their limits

Revision ID: d8f3a1c6b2e4
Revises: b5d2e7f4a901
Create Date: 2026-12-03 10:00:00.000000

- plans: the catalog of plans and their limits (F10, ADR 0010). A null limit means unlimited.
  Seeded with Free, Pro and Business. Prices are placeholders for display; the payment provider
  holds the real ones.
- companies.plan references plans.id (every existing company is on 'free').
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


# revision identifiers, used by Alembic.
revision: str = 'd8f3a1c6b2e4'
down_revision: Union[str, Sequence[str], None] = 'b5d2e7f4a901'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

GIB = 1024 ** 3
TIB = 1024 ** 4

PLANS = [
    {'id': 'free', 'name': 'Free', 'rank': 0, 'storage_bytes': 5 * GIB, 'transcode_minutes_per_month': 60,
     'seats': 3, 'active_links': 10, 'max_upload_bytes': 1 * GIB, 'leak_tracing': False, 'list_price_usd_cents': 0},
    {'id': 'pro', 'name': 'Pro', 'rank': 10, 'storage_bytes': 250 * GIB, 'transcode_minutes_per_month': 1000,
     'seats': 15, 'active_links': 500, 'max_upload_bytes': 2 * GIB, 'leak_tracing': False, 'list_price_usd_cents': 4900},
    {'id': 'business', 'name': 'Business', 'rank': 20, 'storage_bytes': 2 * TIB, 'transcode_minutes_per_month': 5000,
     'seats': 50, 'active_links': None, 'max_upload_bytes': 5 * GIB, 'leak_tracing': True, 'list_price_usd_cents': 19900},
]


def upgrade() -> None:
    """Upgrade schema."""
    plans = op.create_table(
        'plans',
        sa.Column('id', sa.String(length=20), nullable=False),
        sa.Column('name', sa.String(length=100), nullable=False),
        sa.Column('rank', sa.SmallInteger(), nullable=False),
        sa.Column('storage_bytes', sa.BigInteger(), nullable=True),
        sa.Column('transcode_minutes_per_month', sa.Integer(), nullable=True),
        sa.Column('seats', sa.Integer(), nullable=True),
        sa.Column('active_links', sa.Integer(), nullable=True),
        sa.Column('max_upload_bytes', sa.BigInteger(), nullable=False),
        sa.Column('leak_tracing', sa.Boolean(), server_default=sa.false(), nullable=False),
        sa.Column('list_price_usd_cents', sa.Integer(), nullable=True),
        sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
        sa.Column('updated_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
        sa.PrimaryKeyConstraint('id'),
        sa.UniqueConstraint('rank'),
    )
    op.bulk_insert(plans, PLANS)
    op.create_foreign_key('companies_plan_fkey', 'companies', 'plans', ['plan'], ['id'])


def downgrade() -> None:
    """Downgrade schema."""
    op.drop_constraint('companies_plan_fkey', 'companies', type_='foreignkey')
    op.drop_table('plans')
