# /// script
# requires-python = ">=3.11"
# dependencies = ["numpy==2.*", "scipy==1.*"]
# ///
"""
Reference answers for the pairrun statistics tests (spec E10).

Run by hand, once, whenever the datasets change:

    uv run packages/stats/scripts/make_fixtures.py

It builds 50 fixed datasets, computes the same statistics with SciPy and NumPy,
and writes them to packages/stats/fixtures/scipy.json. It also adds 30 series
for the drift check's trend test (spec C9). The TypeScript tests read that file
and must agree to 4 decimal places. CI never runs Python.
"""

import json
import math
from pathlib import Path

import numpy as np
import scipy
from scipy import stats

SEED = 20261207
OUT = Path(__file__).resolve().parent.parent / "fixtures" / "scipy.json"
rng = np.random.default_rng(SEED)


# ---------- the statistics, written the way the TypeScript side defines them ----------


def differences(base, pr, scale):
    """E1: ln(PR / base) for timings; PR - base for CLS."""
    base = np.asarray(base, dtype=float)
    pr = np.asarray(pr, dtype=float)
    return np.log(pr / base) if scale == "log" else pr - base


def hodges_lehmann(d, axis=-1):
    """One-sample Hodges-Lehmann: the median of all Walsh averages (d_i + d_j) / 2, i <= j."""
    d = np.moveaxis(np.asarray(d, dtype=float), axis, -1)
    n = d.shape[-1]
    i, j = np.triu_indices(n)
    walsh = (d[..., i] + d[..., j]) / 2
    return np.median(walsh, axis=-1)


def has_ties_or_zeros(d):
    nz = d[d != 0]
    return len(nz) != len(d) or len(np.unique(np.abs(nz))) != len(nz)


def wilcoxon_method(d):
    """Exact when there are at most 50 non-zero values and no ties or zeros, else the normal approximation."""
    nz = d[d != 0]
    return "exact" if len(nz) <= 50 and not has_ties_or_zeros(d) else "approx"


def wilcoxon(d, alternative, method):
    res = stats.wilcoxon(d, alternative=alternative, zero_method="wilcox", correction=False, method=method)
    return float(res.statistic), float(res.pvalue)


def bca_interval(d, kind):
    """SciPy's BCa bootstrap, many resamples so it is a stable reference.

    Only for continuous data with at least 10 pairs: on coarse or mostly-zero data
    the bootstrap distribution is lumpy and BCa is not a meaningful reference.
    """
    if kind not in ("clean", "large") or len(d) < 10:
        return None
    res = stats.bootstrap(
        (d,),
        hodges_lehmann,
        vectorized=True,
        n_resamples=20000,
        batch=500,
        confidence_level=0.95,
        method="BCa",
        rng=np.random.default_rng(SEED),
    )
    lo, hi = res.confidence_interval
    return [float(lo), float(hi)]


def holm(p):
    p = np.asarray(p, dtype=float)
    m = len(p)
    order = np.argsort(p, kind="stable")
    adj = np.empty(m)
    running = 0.0
    for rank, idx in enumerate(order):
        running = max(running, min(1.0, (m - rank) * p[idx]))
        adj[idx] = running
    return adj


# ---------- the 50 datasets ----------


def timings(n, shift, cv, rounding):
    """Paired timings around 2,000 ms: a shared per-pair drift plus independent noise on each side."""
    s = math.sqrt(math.log(1 + cv**2))
    drift = rng.normal(0, 0.05, n)
    base = 2000 * np.exp(drift + rng.normal(0, s, n))
    pr = 2000 * (1 + shift) * np.exp(drift + rng.normal(0, s, n))
    return np.round(base / rounding) * rounding, np.round(pr / rounding) * rounding


def cls_values(n, shift):
    """CLS-like scores: often exactly the same on both sides."""
    base = np.round(np.abs(rng.normal(0.05, 0.02, n)), 3)
    pr = base.copy()
    changed = rng.random(n) < 0.6
    pr[changed] = np.round(np.abs(base[changed] + shift + rng.normal(0, 0.01, changed.sum())), 3)
    return base, pr


datasets = []
# 20 clean timing sets (no ties, so the exact test applies)
for k, n in enumerate([5, 6, 8, 10, 12, 14, 16, 18, 20, 22, 24, 26, 28, 30, 32, 35, 38, 40, 45, 50]):
    shift = [0.0, 0.03, 0.08, -0.05][k % 4]
    cv = [0.05, 0.10, 0.15][k % 3]
    datasets.append(("clean", "log", *timings(n, shift, cv, 0.1)))
# 10 larger sets (normal approximation)
for k, n in enumerate([51, 55, 60, 64, 70, 75, 80, 90, 100, 120]):
    datasets.append(("large", "log", *timings(n, [0.0, 0.04][k % 2], 0.10, 0.1)))
# 10 coarse timing sets: whole milliseconds with many identical pairs, so ties and zeros appear
for k, n in enumerate([8, 12, 16, 20, 20, 24, 30, 30, 40, 50]):
    base = rng.integers(95, 106, n).astype(float)
    pr = base + rng.integers(-3, 4 + (k % 3), n)
    datasets.append(("ties", "log", base, pr))
# 10 CLS sets (difference scale, many zeros)
for k, n in enumerate([10, 12, 16, 20, 20, 24, 30, 30, 40, 50]):
    datasets.append(("cls", "diff", *cls_values(n, [0.0, 0.01, -0.01][k % 3])))

assert len(datasets) == 50

out = []
for idx, (kind, scale, base, pr) in enumerate(datasets):
    d = differences(base, pr, scale)
    nonzero = int(np.count_nonzero(d))
    entry = {
        "id": f"{idx:02d}-{kind}-n{len(d)}",
        "kind": kind,
        "scale": scale,
        "base": [float(x) for x in base],
        "pr": [float(x) for x in pr],
        "hodgesLehmann": float(hodges_lehmann(d)),
        "bca95": bca_interval(d, kind),
    }
    if nonzero == 0:
        entry["wilcoxon"] = None
    else:
        method = wilcoxon_method(d)
        stat, p_greater = wilcoxon(d, "greater", method)
        _, p_less = wilcoxon(d, "less", method)
        _, p_two = wilcoxon(d, "two-sided", method)
        entry["wilcoxon"] = {
            "method": method,
            "n": nonzero,
            "statistic": stat,
            "pGreater": p_greater,
            "pLess": p_less,
            "pTwoSided": p_two,
        }
    out.append(entry)

# Multiple-comparison corrections on a few p-value lists
p_lists = [
    [0.01, 0.04, 0.03, 0.005],
    [0.001, 0.2, 0.049, 0.049, 0.5, 0.012],
    [0.9, 0.8, 0.7],
    [0.0001],
    list(map(float, rng.uniform(0, 0.2, 30))),
]
corrections = [
    {
        "p": p,
        "holm": [float(x) for x in holm(p)],
        "bh": [float(x) for x in stats.false_discovery_control(p, method="bh")],
    }
    for p in p_lists
]


# ---------- 30 trend series for the drift check (spec C9) ----------
#
# Each series is one side's values in run order. The TypeScript test computes Kendall's tau
# between run number (0, 1, 2…) and value; scipy.stats.kendalltau is the reference. The series
# come from their own generator, so adding them never changes the datasets above.

TREND_SEED = 20261208
trend_rng = np.random.default_rng(TREND_SEED)
DIRECTIONS = ["rising", "falling", "flat"]
TREND_SIGN = {"rising": 1, "falling": -1, "flat": 0}


def drifting_timings(n, direction, cv):
    """Timings around 2,000 ms that drift 15% from the first run to the last, plus noise on each run."""
    drift = 1 + 0.15 * TREND_SIGN[direction] * np.linspace(0, 1, n)
    return np.round(2000 * drift * np.exp(trend_rng.normal(0, cv, n)), 1)


def drifting_levels(n, direction):
    """Whole numbers on a few levels, like a request count, so most values are tied."""
    drift = 1.5 * TREND_SIGN[direction] * np.linspace(0, 1, n)
    return np.round(12 + drift + trend_rng.normal(0, 0.7, n))


def drifting_cls(n, direction):
    """CLS-like scores: mostly exactly 0. Small shifts get more common (rising) or rarer (falling)."""
    chance = 0.3 + 0.25 * TREND_SIGN[direction] * np.linspace(-1, 1, n)
    shifted = trend_rng.random(n) < chance
    return np.where(shifted, np.round(np.abs(trend_rng.normal(0.03, 0.02, n)), 3), 0.0)


trend_inputs = []
# 18 noisy timing series: every size, each in two of the three directions
for k, n in enumerate([3, 4, 5, 8, 10, 20, 30, 40, 80]):
    for direction in (DIRECTIONS[k % 3], DIRECTIONS[(k + 1) % 3]):
        trend_inputs.append(("timing", direction, drifting_timings(n, direction, [0.03, 0.10][k % 2])))
# 6 series on a few whole-number levels (many ties)
for k, n in enumerate([5, 10, 20, 30, 40, 80]):
    trend_inputs.append(("levels", DIRECTIONS[k % 3], drifting_levels(n, DIRECTIONS[k % 3])))
# 6 CLS-like series, mostly exactly 0 (one large tie)
for k, n in enumerate([8, 10, 20, 30, 40, 80]):
    trend_inputs.append(("cls", DIRECTIONS[k % 3], drifting_cls(n, DIRECTIONS[k % 3])))

assert len(trend_inputs) == 30

trend = []
for idx, (kind, direction, values) in enumerate(trend_inputs):
    series_id = f"{idx:02d}-{kind}-{direction}-n{len(values)}"
    # When every value is the same there is nothing to test, and SciPy's NaN can't go in JSON.
    assert len(np.unique(values)) > 1, f"{series_id}: every value is the same; change TREND_SEED"
    res = stats.kendalltau(np.arange(len(values)), values, method="asymptotic")
    trend.append(
        {
            "id": series_id,
            "values": [float(v) for v in values],
            "tau": float(res.statistic),
            "p": float(res.pvalue),
        }
    )

OUT.parent.mkdir(parents=True, exist_ok=True)
OUT.write_text(
    json.dumps(
        {
            "generatedBy": "packages/stats/scripts/make_fixtures.py",
            "scipy": scipy.__version__,
            "numpy": np.__version__,
            "seed": SEED,
            "datasets": out,
            "corrections": corrections,
            "trend": {"seed": TREND_SEED, "series": trend},
        },
        indent=2,
    )
    + "\n"
)
print(
    f"Wrote {len(out)} datasets, {len(corrections)} correction cases and {len(trend)} trend series to {OUT}"
)
