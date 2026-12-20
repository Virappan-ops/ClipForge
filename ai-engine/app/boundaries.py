"""Choose contiguous source intervals; all times are seconds."""

import itertools
from bisect import bisect_left, bisect_right


def speech_spans(words):
    spans = []
    for word in sorted(words, key=lambda w: (w.s, w.e)):
        if word.s == word.e:
            continue
        if spans and word.s < spans[-1][1]:
            spans[-1] = (spans[-1][0], max(spans[-1][1], word.e))
        else:
            spans.append((word.s, word.e))
    return spans


def choose_pair(starts, ends, preferred, peak, minimum, maximum):
    """Nearest legal pair, breaking equal distances toward earlier start/later end."""
    ends = sorted({e for e in ends if e > peak})
    best = None
    for start in starts:
        if start > peak:
            continue
        left = bisect_left(ends, start + minimum)
        right = bisect_right(ends, start + maximum)
        if left >= right:
            continue
        i = bisect_left(ends, preferred[1], left, right)
        for j in {max(left, i - 1), min(right - 1, i)}:
            end = ends[j]
            if minimum <= end - start <= maximum:
                key = (abs(start - preferred[0]) + abs(end - preferred[1]), start, -end)
                if best is None or key < best:
                    best = key
    return (best[1], -best[2]) if best else None


def snap(pair, starts, ends, peak, minimum, maximum):
    # Prefer snapping both edges. If only one can move legally, snap the nearer one.
    both = choose_pair(starts, ends, pair, peak, minimum, maximum)
    if both:
        return both
    options = [
        choose_pair(starts, [pair[1]], pair, peak, minimum, maximum),
        choose_pair([pair[0]], ends, pair, peak, minimum, maximum),
    ]
    return min(
        (p for p in options if p),
        default=pair,
        key=lambda p: (abs(p[0] - pair[0]) + abs(p[1] - pair[1]), p[0], -p[1]),
    )


def clip_bounds(candidate, peak, event, duration, spans, cuts, config, sentence_edges=None):
    minimum = max(config["min_clip_seconds"], event["min"] if event else 0)
    maximum = min(
        config["max_clip_seconds"], duration, event["max"] if event else duration
    )
    if minimum > maximum:
        return None
    width = candidate.end - candidate.start
    pre = post = 0
    if event:
        low, high = event["target"]
        width = max(low, min(width, high))
        pre, post = event["pre"], event["post"]
    length = max(minimum, min(maximum, width + pre + post))
    start = max(0, min(duration - length, peak - length / 2 + (post - pre) / 2))
    preferred = (start, min(duration, start + length))
    # Only words within one maximum clip length of the peak can affect a legal edge.
    local = [(a, b) for a, b in spans if b >= peak - maximum and a <= peak + maximum]
    starts = [a for a, _ in local]
    ends = [b for _, b in local]

    def safe(t):
        i = bisect_left(starts, t) - 1
        return 0 <= t <= duration and (i < 0 or ends[i] <= t)

    # Project the desired interval onto feasible word-safe endpoints. Include
    # length-limit projections so a safe edge can move together with its mate.
    edges = {0, duration, *starts, *ends, *preferred}
    possible_starts = {t for t in edges if safe(t)}
    possible_starts.update(
        t - d for t in edges for d in (minimum, maximum) if safe(t - d)
    )
    possible_ends = {t for t in edges if safe(t)}
    possible_ends.update(
        t + d for t in possible_starts for d in (minimum, maximum) if safe(t + d)
    )
    pair = choose_pair(
        possible_starts, possible_ends, preferred, peak, minimum, maximum
    )
    if pair is None:
        return None
    scene = [t for t in cuts if abs(t - peak) <= maximum and safe(t)]
    pair = snap(pair, scene, scene, peak, minimum, maximum)
    if sentence_edges:
        s_starts = [t for t in sentence_edges[0] if abs(t - peak) <= maximum and safe(t)]
        s_ends = [t for t in sentence_edges[1] if abs(t - peak) <= maximum and safe(t)]
        if s_starts or s_ends:
            pair = snap(pair, s_starts or starts, s_ends or ends, peak, minimum, maximum)
    pair = snap(pair, starts, ends, peak, minimum, maximum)
    # Only the intersections of inter-word gaps with the two edges are trimmable.
    # Interior silence stays in the single contiguous source interval.
    trimmed = trim_edge_gaps(pair, peak, minimum, spans, config["dead_air_gap_seconds"])
    if (
        minimum <= trimmed[1] - trimmed[0] <= maximum
        and safe(trimmed[0])
        and safe(trimmed[1])
    ):
        return trimmed
    return pair


def trim_edge_gaps(pair, peak, minimum, spans, threshold):
    start, end = pair
    for (_, left), (right, _) in itertools.pairwise(spans):
        if right - left < threshold:
            continue
        if left <= start < right:
            start = min(right, peak, end - minimum)
        if left < end <= right and left > peak:
            end = max(left, start + minimum)
    return start, end
