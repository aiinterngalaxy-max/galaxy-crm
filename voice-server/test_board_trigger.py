"""board_meeting_request: Krish's real 8 Oct 2026 sentence and neighbours. Run: py -3 -m pytest test_board_trigger.py"""
import sys, types
for m in ("pipecat",):
    pass
import importlib, re, os

def _load():
    src = open(os.path.join(os.path.dirname(__file__), "twin_call.py"), encoding="utf-8").read()
    ns = {"re": re}
    fx = src[src.index("_FIXES = ["):src.index("class PassphraseGate")]
    mt = src[src.index("# BOARDROOM REQUESTS"):src.index("def board_meeting_request"):]
    fn = src[src.index("def board_meeting_request"):src.index("\n\n\n", src.index("def board_meeting_request"))]
    exec(fx, ns); exec(mt, ns); exec(fn, ns)
    return ns["board_meeting_request"]

f = _load()

def test_real_sentence():
    assert f("I want to know is the funnel ready for Galaxy? Let's have a boardroom meeting with Galaxy.") == "galaxy"

def test_variants():
    assert f("start the board meeting for TOPZCAB") == "topzcab"
    assert f("get all the chiefs together for earthsay") == "earthsay"
    assert f("let's have a meeting with the chiefs") == ""
    assert f("enter the Galaxy OS boardroom") == "galaxyos"

def test_not_a_meeting():
    assert f("what is the funnel status for galaxy") is None
    assert f("change the switch board in the bedroom") is None
