from pipecat.audio.turn.smart_turn.local_smart_turn_v3 import LocalSmartTurnAnalyzerV3

from tailherdr_voice.bot import TURN_SURE, SureTurn


def verdict(monkeypatch, probability):
    monkeypatch.setattr(
        LocalSmartTurnAnalyzerV3,
        "_predict_endpoint",
        lambda self, audio: {"prediction": 1 if probability > 0.5 else 0, "probability": probability},
    )
    # Made without loading the model: only the bar is under test.
    return SureTurn.__new__(SureTurn)._predict_endpoint(None)["prediction"]


def test_a_turn_ends_only_when_the_model_is_sure(monkeypatch):
    assert TURN_SURE == 0.75
    assert verdict(monkeypatch, 0.95) == 1
    assert verdict(monkeypatch, 0.76) == 1


def test_a_likely_but_unsure_ending_waits_for_silence(monkeypatch):
    assert verdict(monkeypatch, 0.74) == 0
    assert verdict(monkeypatch, 0.6) == 0
    assert verdict(monkeypatch, 0.2) == 0
