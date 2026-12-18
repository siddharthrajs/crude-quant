from pathlib import Path

from pydantic_settings import BaseSettings

BACKEND_DIR = Path(__file__).resolve().parent.parent


class Settings(BaseSettings):
    app_name: str = "Crude Quant Dashboard API"
    cors_origins: list[str] = ["http://localhost:5173"]

    # Postgres: users/auth (app/db/) and every market data table this API reads (qh_contracts, qh_settlements,
    # qh_daily_bars, ...). This API only reads the market data; loading it into Postgres is a separate job.
    database_url: str = "postgresql+asyncpg://postgres:postgres@localhost:5432/postgres"

    # Strategy Lab (see app/quant/): the Reuters 1-minute SQLite databases, read-only, and a local cache of the
    # 15-minute bars built from them (the share is slow; the cache makes every load after the first one quick).
    quant_db_dir: Path = Path(r"I:\Energy Apr26\DATABASE\dbs")
    quant_cache_dir: Path = Path.home() / "AppData" / "Local" / "crude_quant_cache"
    # Build/refresh the caches in the background when the API starts. Off: the Reuters-SQLite lab is disabled in
    # the frontend.
    quant_autoload: bool = False

    # Fundamental scenarios (see app/fundamentals/): where the Platts Oilgram PDFs come from, and the local working
    # folder for PDFs, extracted text, fact sheets and forecaster run files. The folder holds licensed Platts content
    # and is git-ignored.
    platts_pdf_url: str = "https://qh-apps.corp.hertshtengroup.com/platts/api/pdf?file=Energy%2F"
    platts_share_dir: Path = Path(r"\\JPR-FS1\JaipurQuant\Public\Tanishq\platts-pdf")
    fundamentals_dir: Path = BACKEND_DIR / "data" / "fundamentals"

    # Username/password auth (see app/auth/)
    jwt_secret_key: str = "change-me"
    jwt_algorithm: str = "HS256"
    access_token_expire_minutes: int = 60 * 12

    class Config:
        env_file = ".env"
        # A .env written for main may carry settings this branch no longer has: ignore them rather than fail.
        extra = "ignore"


settings = Settings()
