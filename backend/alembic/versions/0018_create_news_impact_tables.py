"""create the `news_impact` schema: panic bursts in the front CL / CO outright and the headlines around them

Built from QH time and sales (cached on disk, app/news_impact/tas_cache.py) and cns.headlines by
app/news_impact/build.py. A build replaces every row, so the tables always reflect one set of thresholds.

  events             one burst: onset (true UTC), move, range, volume, sweeps, net aggressor flow, score
  event_headlines    a burst's candidate headlines: published lag_s seconds after onset, weight, the primary one
  headline_reactions each headline x product: the market in the window before it, and the burst it fell after
  builds             when a build ran, what it covered and the thresholds it used

Revision ID: 0018
Revises: 0017
Create Date: 2026-12-01
"""

from alembic import op

revision = "0018"
down_revision = "0017"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("CREATE SCHEMA IF NOT EXISTS news_impact")
    op.execute("""
    CREATE TABLE news_impact.builds (
        id           serial PRIMARY KEY,
        built_at     timestamptz NOT NULL DEFAULT now(),
        first_day    date,
        last_day     date,
        days         jsonb NOT NULL,
        params       jsonb NOT NULL
    )""")
    op.execute("""
    CREATE TABLE news_impact.events (
        id           serial PRIMARY KEY,
        product      text NOT NULL CHECK (product IN ('CL', 'CO')),
        contract     text NOT NULL,
        onset        timestamptz NOT NULL,
        peak         timestamptz NOT NULL,
        burst_end    timestamptz NOT NULL,
        price_before double precision NOT NULL,
        direction    smallint NOT NULL,
        move_ticks   real NOT NULL,
        peak_ticks   real NOT NULL,
        range_ticks  real NOT NULL,
        volume       integer NOT NULL,
        sweeps       integer NOT NULL,
        net_aggr     integer NOT NULL,
        range_ratio  real NOT NULL,
        vol_ratio    real NOT NULL,
        score        real NOT NULL,
        scheduled    boolean NOT NULL DEFAULT false
    )""")
    op.execute("CREATE INDEX events_product_onset ON news_impact.events (product, onset)")
    op.execute("""
    CREATE TABLE news_impact.event_headlines (
        event_id     integer NOT NULL REFERENCES news_impact.events (id) ON DELETE CASCADE,
        headline_id  integer NOT NULL,
        lag_s        integer NOT NULL,
        weight       real NOT NULL,
        is_primary   boolean NOT NULL,
        is_print     boolean NOT NULL,
        PRIMARY KEY (event_id, headline_id)
    )""")
    op.execute("CREATE INDEX event_headlines_headline ON news_impact.event_headlines (headline_id)")
    op.execute("""
    CREATE TABLE news_impact.headline_reactions (
        headline_id  integer NOT NULL,
        product      text NOT NULL CHECK (product IN ('CL', 'CO')),
        move_ticks   real NOT NULL,
        range_ratio  real NOT NULL,
        vol_ratio    real NOT NULL,
        event_id     integer REFERENCES news_impact.events (id) ON DELETE SET NULL,
        PRIMARY KEY (headline_id, product)
    )""")


def downgrade() -> None:
    op.execute("DROP SCHEMA news_impact CASCADE")
