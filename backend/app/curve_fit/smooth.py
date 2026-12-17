"""Smooth fits of a futures curve, and the kink of every structure against them.

A second, model-free fair value next to PCA (app/curve_fit/pca.py). PCA says what the curve's risk factors explain
over a window; a smooth fit says what a curve with no local bumps would look like on each day. A kink is a structure
that is off both: rich (or cheap) against the factors *and* against the smooth curve.

Notation as in pca.py: X (T x N) settlement levels in generic slots, one row per day.

Methods, each giving a smooth level curve Xs (T x N) per day:

  whittaker   Penalised smoother on the 1-month spread curve. With S[t, j] = X[t, j] - X[t, j+1] (front minus back,
              positive in backwardation), the smooth spreads minimise ||S_t - f||^2 + lam ||D_d f||^2, D_d the d-th
              difference operator: f = (I + lam D_d^T D_d)^-1 S_t, one matrix for every day. d = 2 lets the spread
              curve be a straight line (a quadratic level curve) and penalises anything that bends it: a kink in one
              month's spread is exactly what it smooths out. Levels are rebuilt by cumulating the smooth spreads from
              the front and shifting so the day's residuals have zero mean across slots.
  nelson-siegel  Level = b0 + b1 L1(m) + b2 L2(m) at m months out (slot number), with
              L1 = (1 - e^(-m/tau)) / (m/tau) and L2 = L1 - e^(-m/tau); tau is picked per day from a grid, the b's by
              least squares. Three smooth shapes (level, slope, hump): coarser than whittaker on long curves.

For a structure w whose weights sum to zero (spreads, flies, double flies) the level shift does not matter: w^T Xs
is the smooth fair value of the structure itself. Outrights are not scored.

Residual of w: r_t = w^T (X_t - Xs_t), in price units. Unlike the PCA residual it does not average to zero over the
window: a month that is always off the smooth curve (Dec contracts, strip-hedge boundaries) has a persistent mean.
  dist        r_T: how far the structure sits from the smooth curve today
  mean, sd    of r over the window
  z           (r_T - mean) / sd: today against the structure's own usual distance from smooth — the tradeable part
  persistence |mean| / sd: above ~1 the kink is structural (it is usually there); do not fade it on z alone
"""

from typing import Literal

import numpy as np

Method = Literal["whittaker", "nelson-siegel"]

NS_TAUS = np.geomspace(1.0, 36.0, 24)


def _diff_matrix(n: int, d: int) -> np.ndarray:
    D = np.eye(n)
    for _ in range(d):
        D = D[1:] - D[:-1]
    return D


def whittaker(X: np.ndarray, lam: float, order: int = 2) -> np.ndarray:
    """Smooth levels from a penalised fit of each day's 1-month spread curve (see the module doc)."""
    T, N = X.shape
    S = X[:, :-1] - X[:, 1:]
    n = N - 1
    d = min(order, n - 1)
    D = _diff_matrix(n, d)
    H = np.linalg.inv(np.eye(n) + lam * D.T @ D)  # symmetric
    Sf = S @ H
    Xs = np.empty_like(X)
    Xs[:, 0] = 0.0
    Xs[:, 1:] = -np.cumsum(Sf, axis=1)
    Xs += (X - Xs).mean(axis=1, keepdims=True)
    return Xs


def nelson_siegel(X: np.ndarray, first_slot: int) -> np.ndarray:
    """Smooth levels from a per-day Nelson-Siegel fit against months out (see the module doc)."""
    T, N = X.shape
    m = np.arange(first_slot, first_slot + N, dtype=float)
    bases = []
    for tau in NS_TAUS:
        x = m / tau
        l1 = (1 - np.exp(-x)) / x
        A = np.column_stack([np.ones(N), l1, l1 - np.exp(-x)])
        P = A @ np.linalg.pinv(A)  # projection onto the three shapes
        bases.append(P)
    Xs = np.empty_like(X)
    for t in range(T):
        best, best_sse = None, np.inf
        for P in bases:
            f = P @ X[t]
            sse = float(np.sum((X[t] - f) ** 2))
            if sse < best_sse:
                best, best_sse = f, sse
        Xs[t] = best
    return Xs


def smooth(X: np.ndarray, method: Method, lam: float, first_slot: int) -> np.ndarray:
    if X.shape[1] < 4:
        raise ValueError("need at least 4 slots")
    return whittaker(X, lam) if method == "whittaker" else nelson_siegel(X, first_slot)


def smooth_partial(x: np.ndarray, method: Method, lam: float, first_slot: int) -> np.ndarray | None:
    """Smooth levels for one curve `x` with NaN where a slot has no price (a live curve). Whittaker weights the missing
    1-month spreads to zero (f = (W + lam D^T D)^-1 W s); Nelson-Siegel fits on the slots that are there. The level
    shift makes the residuals average zero over the slots that are there. None with too few slots."""
    ok = np.isfinite(x)
    N = len(x)
    if ok.sum() < 4:
        return None
    if method == "whittaker":
        s = x[:-1] - x[1:]
        w = np.isfinite(s).astype(float)
        if w.sum() < 3:
            return None
        n = N - 1
        D = _diff_matrix(n, min(2, n - 1))
        fs = np.linalg.solve(np.diag(w) + lam * D.T @ D, w * np.nan_to_num(s))
        xs = np.concatenate([[0.0], -np.cumsum(fs)])
    else:
        m = np.arange(first_slot, first_slot + N, dtype=float)
        best, best_sse = None, np.inf
        for tau in NS_TAUS:
            u = m / tau
            l1 = (1 - np.exp(-u)) / u
            A = np.column_stack([np.ones(N), l1, l1 - np.exp(-u)])
            b, *_ = np.linalg.lstsq(A[ok], x[ok], rcond=None)
            f = A @ b
            sse = float(np.sum((x[ok] - f[ok]) ** 2))
            if sse < best_sse:
                best, best_sse = f, sse
        xs = best
    return xs + float(np.mean(x[ok] - xs[ok]))


def evaluate(w: np.ndarray, X: np.ndarray, Xs: np.ndarray) -> dict:
    """Distance from the smooth curve today, its window mean / sd, z against that and the persistence (module doc)."""
    from app.curve_fit.pca import half_life

    r = (X - Xs) @ w
    mean = float(r.mean())
    sd = float(np.std(r, ddof=1))
    ok = sd > 1e-12
    return {
        "smooth_fair": float(Xs[-1] @ w),
        "dist": float(r[-1]),
        "dist_mean": mean,
        "dist_sd": sd,
        "z": float((r[-1] - mean) / sd) if ok else None,
        "persistence": float(abs(mean) / sd) if ok else None,
        "half_life": half_life(r - mean),
    }
