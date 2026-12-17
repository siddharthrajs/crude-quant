"""PCA of a futures curve in generic-slot space, and the rich/cheap of every structure on it.

Notation. The panel has T settlement days and N slots (c_s .. c_{s+N-1}).
  X  (T x N)  settlement levels: X[t, j] is the contract in slot j on day t.
  D  (T-1 x N) daily changes, contract-consistent: D[t, j] is the change, from day t-1 to day t, of the contract
              that is in slot j on day t. A roll never shows up as a jump: on the day after an expiry, slot 1's
              change is the new front's own change, not new front minus old front.

Fit. The covariance C is taken of D (basis "changes", the default: changes are close to stationary, so the factors
are the curve's risk factors) or of X (basis "levels": factors of the curve's shape over the window, which absorb
its trends). C = E diag(lambda) E^T with lambda descending; E_k is the first k columns. Signs are fixed so the
factors read the same day to day: PC1 has positive sum (level up), PC2 is front-minus-back positive (backwardation
steepening), PC3+ is positive where its largest loading is (for PC3, usually the ends against the belly).

Fair value. With mu the window mean of X, the scores are F = (X - mu) E_k, the fitted curve is
X_hat = mu + F E_k^T and the residual R = X - X_hat = (X - mu)(I - E_k E_k^T): the part of each day's curve the k
factors do not explain. R has zero mean over the window by construction.

A structure is a weight vector w over the slots (spread e_i - e_j, fly e_i - 2 e_j + e_l, ...). Everything about it
is linear in w:
  value      w^T x_T                     fair      w^T x_hat_T
  residual   r_t = w^T R_t               z         r_T / sd(r)           (in-sample over the window)
  exposure   beta = E_k^T w              dollars per unit move of each factor
  factor share  w^T E_k L_k E_k^T w / w^T C w   share of the structure's variance the k factors explain; a low
             share means the structure is mostly idiosyncratic, which is what a relative-value trade wants
  half-life  from an AR(1) fit r_t = a + b r_{t-1}: -ln 2 / ln b for 0 < b < 1, in settlement days
  hedge      the structure re-weighted to be neutral to PC1 .. PC(m-1), m = number of legs: the first leg keeps its
             weight and the other m-1 are solved for (needs k >= m-1). For a fly that is the PCA-weighted fly,
             neutral to level and slope; for a spread, the level-neutral ratio.
"""

from dataclasses import dataclass
from typing import Literal

import numpy as np

Basis = Literal["changes", "levels"]


@dataclass
class PcaFit:
    values: np.ndarray  # all N eigenvalues, descending
    loadings: np.ndarray  # N x k, orthonormal columns
    cov: np.ndarray  # N x N
    mu: np.ndarray  # N
    scores: np.ndarray  # T x k
    fitted: np.ndarray  # T x N
    resid: np.ndarray  # T x N


def _orient(E: np.ndarray) -> np.ndarray:
    E = E.copy()
    n = E.shape[0]
    for i in range(E.shape[1]):
        v = E[:, i]
        if i == 0:
            s = v.sum()
        elif i == 1:
            s = v[: max(1, n // 3)].mean() - v[-max(1, n // 3) :].mean()
        else:
            s = v[np.argmax(np.abs(v))]
        if s < 0:
            E[:, i] = -v
    return E


def fit(X: np.ndarray, D: np.ndarray, k: int, basis: Basis = "changes") -> PcaFit:
    if X.ndim != 2 or X.shape[0] < 3 or k < 1 or k > X.shape[1]:
        raise ValueError("bad panel or factor count")
    src = D if basis == "changes" else X
    C = np.cov(src, rowvar=False, ddof=1)
    lam, vec = np.linalg.eigh(C)
    order = np.argsort(lam)[::-1]
    lam, vec = np.clip(lam[order], 0.0, None), vec[:, order]
    E = _orient(vec[:, :k])
    mu = X.mean(axis=0)
    F = (X - mu) @ E
    fitted = mu + F @ E.T
    return PcaFit(values=lam, loadings=E, cov=C, mu=mu, scores=F, fitted=fitted, resid=X - fitted)


def project(x: np.ndarray, f: PcaFit) -> np.ndarray | None:
    """Fitted curve for one curve `x` (NaN where a slot has no price) on a fit's factors: the scores are least squares
    on the slots that are there, so a partial live curve still gets a full fitted curve. None with too few slots."""
    ok = np.isfinite(x)
    E = f.loadings
    if ok.sum() < E.shape[1] + 1:
        return None
    s, *_ = np.linalg.lstsq(E[ok], x[ok] - f.mu[ok], rcond=None)
    return f.mu + E @ s


def half_life(r: np.ndarray) -> float | None:
    """Mean-reversion half-life in steps from an AR(1) fit; None when it does not mean-revert (b outside (0, 1))."""
    if len(r) < 10:
        return None
    x, y = r[:-1], r[1:]
    vx = np.var(x)
    if vx <= 0:
        return None
    b = np.cov(x, y, ddof=0)[0, 1] / vx
    if not 0 < b < 1:
        return None
    return float(-np.log(2) / np.log(b))


def hedge_weights(w: np.ndarray, E: np.ndarray) -> np.ndarray | None:
    """`w` re-weighted to be neutral to the first m-1 factors (m = its legs), first leg fixed; None if not solvable."""
    legs = np.flatnonzero(w)
    m = len(legs)
    if m < 2 or E.shape[1] < m - 1:
        return None
    first, rest = legs[0], legs[1:]
    A = E[rest, : m - 1].T  # (m-1) x (m-1): factor loadings of the free legs
    b = -w[first] * E[first, : m - 1]
    if abs(np.linalg.det(A)) < 1e-10:
        return None
    sol = np.linalg.solve(A, b)
    out = np.zeros_like(w, dtype=float)
    out[first] = w[first]
    out[rest] = sol
    return out


def evaluate(w: np.ndarray, X: np.ndarray, f: PcaFit) -> dict:
    """Value, fair value, residual statistics, exposures and hedge of the structure `w` (see the module doc)."""
    r = f.resid @ w
    sd = float(np.std(r, ddof=1))
    var_total = float(w @ f.cov @ w)
    E, lam = f.loadings, f.values[: f.loadings.shape[1]]
    beta = E.T @ w
    var_factor = float(np.sum(beta**2 * lam))
    hw = hedge_weights(w, E)
    z_h = None
    if hw is not None:
        rh = f.resid @ hw
        sdh = float(np.std(rh, ddof=1))
        z_h = float(rh[-1] / sdh) if sdh > 1e-12 else None
    return {
        "value": float(X[-1] @ w),
        "fair": float(f.fitted[-1] @ w),
        "resid": float(r[-1]),
        "resid_sd": sd,
        "z": float(r[-1] / sd) if sd > 1e-12 else None,
        "half_life": half_life(r),
        "factor_share": min(1.0, var_factor / var_total) if var_total > 1e-12 else None,
        "exposures": beta.tolist(),
        "hedge": None if hw is None else hw.tolist(),
        "z_hedged": z_h,
    }


def stability(prev: np.ndarray, cur: np.ndarray) -> list[float]:
    """|cos| between each factor's loadings in two fits: 1 is the same shape, below ~0.9 the factor has moved."""
    return [float(abs(prev[:, i] @ cur[:, i])) for i in range(min(prev.shape[1], cur.shape[1]))]
