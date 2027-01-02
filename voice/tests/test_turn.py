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


def flushing(flushes):
    """A FlushingTurnStop whose recognizer answers a flush with these values, with Pipecat's own reporting recorded."""
    import asyncio

    from tailherdr_voice.bot import FlushingTurnStop

    calls, reported = [], []

    async def flush():
        calls.append(1)
        return flushes.pop(0)

    stop = FlushingTurnStop.__new__(FlushingTurnStop)
    stop._flush, stop._flushed = flush, False
    stop._turn_complete, stop._text, stop._transcript_finalized, stop._timeout_task, stop._wait_for_transcript = False, "", False, None, True

    async def report():
        reported.append(1)

    stop.report_user_turn_stopped = report
    return stop, calls, reported, asyncio.run


def test_a_complete_turn_asks_the_recognizer_for_its_final_text_once():
    stop, calls, reported, run = flushing([True])
    run(stop._maybe_report_user_turn_stopped())  # the turn is not judged complete yet
    assert calls == []
    stop._turn_complete = True
    run(stop._maybe_report_user_turn_stopped())
    assert calls == [1] and reported == []  # asked; the turn waits for the final text
    stop._text, stop._transcript_finalized = "what's on notes", True  # it arrives
    run(stop._maybe_report_user_turn_stopped())
    assert calls == [1] and reported == [1]


def test_a_turn_with_nothing_left_to_hand_over_closes_as_before():
    stop, calls, reported, run = flushing([False])
    stop._turn_complete, stop._text, stop._transcript_finalized = True, "send it", True
    run(stop._maybe_report_user_turn_stopped())
    assert calls == [1] and reported == [1]


def test_speaking_again_lets_the_next_pause_ask_again():
    stop, calls, reported, run = flushing([True, True])
    stop._turn_complete = True
    run(stop._maybe_report_user_turn_stopped())
    run(stop._discard_pending_end_of_turn())  # the user went on speaking
    stop._turn_complete = True
    run(stop._maybe_report_user_turn_stopped())
    assert calls == [1, 1]


def test_a_new_recognizer_stream_starts_with_the_audio_just_heard(monkeypatch):
    import asyncio
    from collections import deque

    from tailherdr_voice import bot

    class Stream:
        def __init__(self, loop=None):
            self.closed, self.got = False, []

        async def put(self, audio):
            self.got.append(audio)

        async def close(self):
            self.closed = True

    monkeypatch.setattr(bot, "AudioChunkIterator", Stream)
    stt = bot.HeardSTT.__new__(bot.HeardSTT)
    stt._recent, stt._recent_bytes, stt._sample_rate = deque(), 0, 16000
    stt._audio_iterator = old = Stream()
    stt.get_event_loop = lambda: None
    stt.create_task = lambda coro: coro.close()
    stt._thread_task_handler = lambda: asyncio.sleep(0)

    async def scenario():
        for i in range(50):  # one second of audio in 20 ms chunks
            async for _ in stt.run_stt(bytes([i]) * 640):
                pass
        await stt._fresh_stream()

    asyncio.run(scenario())
    fresh = stt._audio_iterator
    assert old.closed and len(old.got) == 50
    lead_in = sum(len(c) for c in fresh.got) / 2 / 16000
    assert bot.STREAM_LEAD_IN_SECS <= lead_in < bot.STREAM_LEAD_IN_SECS + 0.02
    assert fresh.got[-1] == bytes([49]) * 640  # the latest audio, in order


def test_the_last_resort_waits_while_the_silence_rule_is_pending():
    from types import SimpleNamespace

    from tailherdr_voice.bot import TURN_FALLBACK_SECS, TURN_LAST_RESORT_SECS, FlushingTurnStop

    # The silence rule is the longer wait, so without this the last resort would cut it short.
    assert TURN_FALLBACK_SECS > TURN_LAST_RESORT_SECS
    stop = FlushingTurnStop.__new__(FlushingTurnStop)
    stop._turn_analyzer = SimpleNamespace(speech_triggered=True)  # the model said "not finished"
    assert stop.decision_scheduled
    stop._turn_analyzer = SimpleNamespace(speech_triggered=False)  # no verdict pending
    assert not stop.decision_scheduled


def test_a_short_answer_closes_the_turn_that_its_text_starts():
    """"Yes" is over, and judged complete, before the recognizer has produced
    a word. Its final text, asked for at that moment, then starts the turn."""
    stop, calls, reported, run = flushing([True])
    stop._timeout_expired = stop._vad_stopped = False
    stop._turn_complete = True  # the verdict, with no words yet
    run(stop._maybe_report_user_turn_stopped())
    assert calls == [1] and reported == []
    run(stop.handle_user_turn_started())  # the final text arrives and starts the turn
    stop._text, stop._transcript_finalized = "Yes", True
    run(stop._maybe_report_user_turn_stopped())
    assert calls == [1] and reported == [1]


def test_a_turn_that_starts_otherwise_is_not_complete():
    stop, calls, reported, run = flushing([])
    stop._timeout_expired = stop._vad_stopped = False
    stop._turn_complete = True  # a verdict, but nothing was asked of the recognizer
    run(stop.handle_user_turn_started())
    assert not stop._turn_complete and not stop._flushed


def test_the_recognizer_is_asked_when_it_heard_speech_but_has_no_words_yet(monkeypatch):
    import asyncio
    from collections import deque

    from tailherdr_voice import bot

    class Stream:
        def __init__(self, loop=None):
            self.closed = False

        async def put(self, audio):
            pass

        async def close(self):
            self.closed = True

    monkeypatch.setattr(bot, "AudioChunkIterator", Stream)
    stt = bot.HeardSTT.__new__(bot.HeardSTT)
    stt._recent, stt._words_at, stt._spoken = deque(), None, False
    stt._audio_iterator = first = Stream()
    stt.get_event_loop = lambda: None
    stt.create_task = lambda coro: coro.close()
    stt._thread_task_handler = lambda: asyncio.sleep(0)

    assert asyncio.run(stt.flush()) is False and not first.closed  # silence: nothing to ask for
    stt._spoken = True  # the user said something short
    assert asyncio.run(stt.flush()) is True and first.closed
    assert asyncio.run(stt.flush()) is False  # and the new stream has heard nothing yet
