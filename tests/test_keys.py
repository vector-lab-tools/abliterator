# Abliterator
# Copyright (C) 2026 David M. Berry
# SPDX-License-Identifier: GPL-3.0-or-later
"""The key: which notes it keeps out, its root, what counts as a key, and that Off leaves the model's input as it was."""
import re
from pathlib import Path

import pytest

from abliterator import keys as K


def test_there_are_24_keys_and_each_blocks_five_notes_of_twelve():
    assert len(K.KEYS) == len(set(K.KEYS)) == 24
    for k in K.KEYS:
        n = K.notes(k)
        assert len(n) == 128 and len({i % 12 for i, v in enumerate(n) if v == 0}) == 5
        assert {v for v in n} == {-1, 0, 3} and n.count(3) == 1


def test_the_root_is_low_and_in_the_key():
    for k in K.KEYS:
        root = K.parse(k)[0]
        at = K.notes(k).index(3)
        assert at % 12 == root and 36 <= at <= 47


def test_relative_keys_share_their_notes_and_differ_in_the_root():
    a, c = K.notes("A min"), K.notes("C maj")
    assert [v == 0 for v in a] == [v == 0 for v in c] and a.index(3) != c.index(3)


@pytest.mark.parametrize("given, kept", [("A min", "A min"), (" Eb  maj ", "Eb maj"), ("C# min", "C# min"), ("A min loose", "A min loose"), ("F# min 1", "F# min 1"), ("F# min loose 3", "F# min loose 3"),
                                         ("F# min 4", None), ("F# min 1 loose", None), ("F# min 1 2", None), ("loose 1", None), ("", None), (None, None),
                                         ("Off", None), ("H min", None), ("A", None), ("A min tight", None), ("a min", None), (3, None)])
def test_clean(given, kept):
    assert K.clean(given) == kept


def test_loose_lets_the_key_go_for_most_of_each_cycle():
    sent = [K.at_frame("A min loose 2", f) for f in range(2 * K.LOOSE_OF)]
    assert sent[:K.LOOSE_OF] == sent[K.LOOSE_OF:] and sent.count(None) == 2 * (K.LOOSE_OF - K.LOOSE_ON)
    assert sent[0] == "A min loose 2" and K.notes(sent[0]) == K.notes("A min 2")
    assert {K.at_frame("A min 2", f) for f in range(K.LOOSE_OF)} == {"A min 2"} and K.at_frame("", 3) is None


def test_the_root_goes_to_the_octave_chosen_and_nothing_else_changes():
    for k in K.KEYS:
        root, base = K.parse(k)[0], K.notes(k)
        for o in (1, 2, 3):
            n = K.notes(f"{k} {o}")
            assert n.index(3) == 12 * (o + 1) + root and n.count(3) == 1
            assert [v == 0 for v in n] == [v == 0 for v in base] and K.notes(f"{k} loose {o}") == n
    assert K.notes("F# min").index(3) == K.notes("F# min 2").index(3) and K.notes("A min").index(3) == K.notes("A min 2").index(3)


def test_the_page_offers_the_same_keys():
    js = (Path(__file__).parents[1] / "web" / "app.js").read_text()
    names = re.findall(r'"([^"]+)"', re.search(r"const KEY_NAMES = \[(.*?)\]", js).group(1))
    assert names == K.NAMES


def _proc():
    """A Proc's conditioning without the model: what it would hand to _build_conditioning."""
    M = pytest.importorskip("abliterator.mrt2_proc")
    p = M.Proc.__new__(M.Proc)
    calls = []

    class Model:
        def _build_conditioning(self, cond, **kw):
            calls.append((cond, kw))
            return len(calls)
    p.key, p.notes_key, p.mrt, p.tokens = "style", "notes", Model(), lambda prompt: [1, 2, 3]
    return M, p, calls


def test_off_sends_the_model_what_it_was_sent_before_there_was_a_key():
    M, p, calls = _proc()
    for s in (dict(M.DEFAULTS), {**M.DEFAULTS, "key": ""}, {**M.DEFAULTS, "key": None}, {**M.DEFAULTS, "key": "nonsense"}):
        p.conditioning("x", s)
        assert calls[-1] == ({"style": [1, 2, 3]}, {"cfg_scales": {"musiccoca": 3.0}, "temperature": 1.3, "top_k": 40})


def test_a_key_adds_the_notes_and_their_guidance():
    M, p, calls = _proc()
    p.conditioning("x", {**M.DEFAULTS, "key": "E maj"})
    assert calls[-1] == ({"style": [1, 2, 3], "notes": K.notes("E maj")}, {"cfg_scales": {"musiccoca": 3.0, "notes": K.GUIDANCE}, "temperature": 1.3, "top_k": 40})


def test_with_no_key_the_recipe_has_no_entry_for_one():
    M, _, _ = _proc()
    s = dict(M.DEFAULTS)
    M.set_key(s, "A min")
    assert s["key"] == "A min"
    M.set_key(s, "")
    assert s == M.DEFAULTS
