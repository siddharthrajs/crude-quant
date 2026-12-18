"""How long after a burst in the front CL / CO outright a headline about it is published.

FinancialJuice (the only source in cns.headlines) posts unscheduled news a median ~38 s *after* the market moves on
it (10th-90th percentile ~12-95 s), because the algos trade the original wire / TV / social post. So a burst's candidate headlines are those published from LAG_MIN to LAG_MAX seconds after its onset,
weighted by how typical that lag is.

The bursts, their headlines and every headline's reaction are built elsewhere and read from the news_impact tables.
"""

import numpy as np

LAG_MIN, LAG_MAX = -15, 120


def lag_weight(lag: np.ndarray) -> np.ndarray:
    """How typical a headline lag is (1 = the core of the measured distribution, 12-60 s)."""
    lag = np.asarray(lag, dtype=float)
    w = np.interp(lag, [-15, -5, 5, 12, 60, 90, 120], [0.15, 0.3, 0.6, 1.0, 1.0, 0.5, 0.25])
    return np.where((lag < LAG_MIN) | (lag > LAG_MAX), 0.0, w)
