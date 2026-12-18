import logging
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app.config import settings
from app.fundamentals.api import listener as fnd_listener, router as fnd_router
from app.news import listener as news_listener, router as news_router
from app.news_impact.api import router as news_impact_router
from app.quant.source import PRODUCTS as QUANT_PRODUCTS, store as quant_store
from app.routers.auth import router as auth_router
from app.routers.curve_lab import router as curve_lab_router
from app.routers.curve_lab_2 import router as curve_lab_2_router
from app.routers.curve_lab_2_distribution import router as curve_lab_2_distribution_router
from app.routers.curve_lab_2_roll import router as curve_lab_2_roll_router
from app.routers.curve_lab_2_roll_curve import router as curve_lab_2_roll_curve_router
from app.routers.curve_lab_2_seasonality import router as curve_lab_2_seasonality_router
from app.routers.curve_lab_2_roll_flow import router as curve_lab_2_roll_flow_router
from app.routers.curve_fitting import router as curve_fitting_router
from app.routers.dd import router as dd_router
from app.routers.manager import router as manager_router
from app.routers.paper_positions import router as paper_positions_router
from app.routers.positions import router as positions_router
from app.routers.quant import router as quant_router
from app.routers.seasonality import router as seasonality_router
from app.routers.teams import router as teams_router
from app.routers.watchlist import router as watchlist_router

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger(__name__)


@asynccontextmanager
async def lifespan(app: FastAPI):
    news_listener.start()
    fnd_listener.start()
    if settings.quant_autoload:
        # Build/refresh the Strategy Lab caches from the SQLite share in the background.
        for product in QUANT_PRODUCTS:
            quant_store.ensure(product)
    yield
    await news_listener.stop()
    await fnd_listener.stop()


app = FastAPI(title=settings.app_name, lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.cors_origins,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.include_router(news_router)
app.include_router(news_impact_router)
app.include_router(fnd_router)
app.include_router(auth_router)
app.include_router(teams_router)
app.include_router(positions_router)
app.include_router(paper_positions_router)
app.include_router(manager_router)
app.include_router(seasonality_router)
app.include_router(curve_lab_router)
app.include_router(curve_lab_2_router)
app.include_router(curve_lab_2_distribution_router)
app.include_router(curve_lab_2_roll_router)
app.include_router(curve_lab_2_roll_curve_router)
app.include_router(curve_lab_2_roll_flow_router)
app.include_router(curve_lab_2_seasonality_router)
app.include_router(curve_fitting_router)
app.include_router(watchlist_router)
app.include_router(quant_router)
app.include_router(dd_router)


@app.get("/health")
def health() -> dict[str, str]:
    return {"status": "ok"}
