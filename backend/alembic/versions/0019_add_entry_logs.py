"""keep each position's entry history, and copy it onto the journal rows it exits into

A position's fills are consumed oldest-first as it is exited, so once it closes nothing records how it
was built up. `positions.entry_log` is an append-only list of every entry in the position's current
lifecycle ([{"fill_id", "size", "price", "at"}], reset when it flips side); each journal row snapshots it
into `entries`, so the journal can show one trade per position with its scale-ins and partial exits.
Live and paper tables alike. Open positions are backfilled from their remaining fills.

Revision ID: 0019
Revises: 0018
Create Date: 2026-12-15
"""

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects.postgresql import JSONB

revision = "0019"
down_revision = "0018"
branch_labels = None
depends_on = None

POSITION_TABLES = (("positions", "position_fills"), ("paper_positions", "paper_position_fills"))
JOURNAL_TABLES = ("trade_journal_entries", "paper_trade_journal_entries")


def upgrade() -> None:
    for table, fills in POSITION_TABLES:
        op.add_column(table, sa.Column("entry_log", JSONB(), nullable=True))
        op.execute(
            f"""
            UPDATE {table} p SET entry_log = (
                SELECT COALESCE(jsonb_agg(jsonb_build_object(
                    'fill_id', f.id, 'size', f.size, 'price', f.price::float8, 'at', to_char(f.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
                ) ORDER BY f.created_at, f.id), '[]'::jsonb)
                FROM {fills} f WHERE f.position_id = p.id
            )
            WHERE p.status = 'open'
            """
        )
    for table in JOURNAL_TABLES:
        op.add_column(table, sa.Column("entries", JSONB(), nullable=True))


def downgrade() -> None:
    for table in JOURNAL_TABLES:
        op.drop_column(table, "entries")
    for table, _ in POSITION_TABLES:
        op.drop_column(table, "entry_log")
