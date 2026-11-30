"""roles, self-serve onboarding, magic links, encrypted IdP secrets

Revision ID: b5d2e7f4a901
Revises: 7a4e9c1d2b30
Create Date: 2026-11-30 14:00:00.000000

- users.role (owner/admin/creator/viewer); the earliest user of each company becomes its owner.
  users.manager_id and users.is_master_account (never used) are dropped.
- companies gain name, domain verification, plan and default_role; companies that existed before
  were set up by hand, so they count as verified. The domain is unique among verified companies only.
- companies.oidc_client_secret (plain text) becomes oidc_client_secret_enc (envelope-encrypted with
  the active key-encryption key from SECRETS_KEKS, so that setting must be present to migrate).
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

from app.core.secrets_box import get_box, oidc_secret_context


# revision identifiers, used by Alembic.
revision: str = 'b5d2e7f4a901'
down_revision: Union[str, Sequence[str], None] = '7a4e9c1d2b30'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

ROLES = ('owner', 'admin', 'creator', 'viewer')


def upgrade() -> None:
    """Upgrade schema."""
    role = postgresql.ENUM(*ROLES, name='user_role')
    role.create(op.get_bind())

    op.add_column('users', sa.Column('role', postgresql.ENUM(*ROLES, name='user_role', create_type=False), server_default='creator', nullable=False))
    op.add_column('users', sa.Column('invited_by', sa.Integer(), nullable=True))
    op.add_column('users', sa.Column('last_login_at', sa.DateTime(timezone=True), nullable=True))
    op.create_foreign_key('users_invited_by_fkey', 'users', 'users', ['invited_by'], ['id'])
    op.drop_constraint('users_manager_id_fkey', 'users', type_='foreignkey')
    op.drop_column('users', 'manager_id')
    op.drop_column('users', 'is_master_account')
    op.execute("""
        UPDATE users SET role = 'owner' WHERE id IN (
            SELECT DISTINCT ON (company_id) id FROM users ORDER BY company_id, created_at, id
        )""")

    op.add_column('companies', sa.Column('name', sa.String(length=200), server_default='', nullable=False))
    op.add_column('companies', sa.Column('domain_verification_token', sa.String(length=64), nullable=True))
    op.add_column('companies', sa.Column('domain_verified_at', sa.DateTime(timezone=True), nullable=True))
    op.add_column('companies', sa.Column('oidc_client_secret_enc', sa.Text(), nullable=True))
    op.add_column('companies', sa.Column('plan', sa.String(length=20), server_default='free', nullable=False))
    op.add_column('companies', sa.Column('default_role', postgresql.ENUM(*ROLES, name='user_role', create_type=False), server_default='creator', nullable=False))
    op.alter_column('companies', 'oidc_issuer_url', existing_type=sa.String(length=512), nullable=True)
    op.alter_column('companies', 'oidc_client_id', existing_type=sa.String(length=255), nullable=True)
    op.execute("UPDATE companies SET domain = lower(domain), name = domain, domain_verified_at = now()")

    bind = op.get_bind()
    box = get_box()
    for company_id, secret in bind.execute(sa.text('SELECT id, oidc_client_secret FROM companies')).all():
        if secret:
            bind.execute(
                sa.text('UPDATE companies SET oidc_client_secret_enc = :enc WHERE id = :id'),
                {'enc': box.encrypt(secret, oidc_secret_context(company_id)), 'id': company_id},
            )
    op.drop_column('companies', 'oidc_client_secret')

    op.drop_constraint('companies_domain_key', 'companies', type_='unique')
    op.create_index('uq_companies_verified_domain', 'companies', ['domain'], unique=True, postgresql_where=sa.text('domain_verified_at IS NOT NULL'))

    op.create_table('magic_link_tokens',
    sa.Column('id', sa.Integer(), nullable=False),
    sa.Column('email', sa.String(length=320), nullable=False),
    sa.Column('token_hash', sa.String(length=64), nullable=False),
    sa.Column('purpose', sa.String(length=20), nullable=False),
    sa.Column('company_name', sa.String(length=200), nullable=True),
    sa.Column('expires_at', sa.DateTime(timezone=True), nullable=False),
    sa.Column('consumed_at', sa.DateTime(timezone=True), nullable=True),
    sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
    sa.PrimaryKeyConstraint('id'),
    sa.UniqueConstraint('token_hash')
    )
    op.create_index('ix_magic_link_tokens_email_created_at', 'magic_link_tokens', ['email', 'created_at'], unique=False)


def downgrade() -> None:
    """Downgrade schema. Companies without an IdP cannot be represented before this revision and are deleted with their users."""
    op.drop_index('ix_magic_link_tokens_email_created_at', table_name='magic_link_tokens')
    op.drop_table('magic_link_tokens')
    op.drop_index('uq_companies_verified_domain', table_name='companies', postgresql_where=sa.text('domain_verified_at IS NOT NULL'))

    op.add_column('companies', sa.Column('oidc_client_secret', sa.String(length=512), nullable=True))
    bind = op.get_bind()
    box = get_box()
    for company_id, enc in bind.execute(sa.text('SELECT id, oidc_client_secret_enc FROM companies WHERE oidc_client_secret_enc IS NOT NULL')).all():
        bind.execute(
            sa.text('UPDATE companies SET oidc_client_secret = :s WHERE id = :id'),
            {'s': box.decrypt(enc, oidc_secret_context(company_id)), 'id': company_id},
        )
    no_idp = "SELECT id FROM companies WHERE oidc_client_secret IS NULL OR oidc_issuer_url IS NULL OR oidc_client_id IS NULL OR domain_verified_at IS NULL"
    op.execute(f"DELETE FROM refresh_tokens WHERE user_id IN (SELECT id FROM users WHERE company_id IN ({no_idp}))")
    op.execute(f"UPDATE users SET invited_by = NULL WHERE invited_by IN (SELECT id FROM users WHERE company_id IN ({no_idp}))")
    op.execute(f"DELETE FROM users WHERE company_id IN ({no_idp})")
    op.execute(f"DELETE FROM companies WHERE id IN ({no_idp})")
    op.alter_column('companies', 'oidc_client_secret', existing_type=sa.String(length=512), nullable=False)
    op.alter_column('companies', 'oidc_client_id', existing_type=sa.String(length=255), nullable=False)
    op.alter_column('companies', 'oidc_issuer_url', existing_type=sa.String(length=512), nullable=False)
    op.create_unique_constraint('companies_domain_key', 'companies', ['domain'])
    op.drop_column('companies', 'default_role')
    op.drop_column('companies', 'plan')
    op.drop_column('companies', 'oidc_client_secret_enc')
    op.drop_column('companies', 'domain_verified_at')
    op.drop_column('companies', 'domain_verification_token')
    op.drop_column('companies', 'name')

    op.add_column('users', sa.Column('is_master_account', sa.Boolean(), server_default=sa.false(), nullable=False))
    op.add_column('users', sa.Column('manager_id', sa.Integer(), nullable=True))
    op.create_foreign_key('users_manager_id_fkey', 'users', 'users', ['manager_id'], ['id'])
    op.drop_constraint('users_invited_by_fkey', 'users', type_='foreignkey')
    op.drop_column('users', 'last_login_at')
    op.drop_column('users', 'invited_by')
    op.drop_column('users', 'role')
    postgresql.ENUM(name='user_role').drop(op.get_bind())
