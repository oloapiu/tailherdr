"""One call: audio in, speech to text, one model with tools, text to speech, audio out.

The layout follows the "generic" example of NVIDIA's nemotron-voice-agent
blueprint, which drives the same speech services with stock Pipecat classes.
"""

from __future__ import annotations

import asyncio
import sys
import time
from collections import deque

from loguru import logger
from pipecat.audio.turn.smart_turn.base_smart_turn import SmartTurnParams
from pipecat.audio.turn.smart_turn.local_smart_turn_v3 import LocalSmartTurnAnalyzerV3
from pipecat.audio.vad.silero import SileroVADAnalyzer
from pipecat.audio.vad.vad_analyzer import VADParams
from pipecat.frames.frames import (
    BotStartedSpeakingFrame,
    BotStoppedSpeakingFrame,
    Frame,
    InterimTranscriptionFrame,
    InterruptionFrame,
    LLMContextFrame,
    LLMFullResponseEndFrame,
    LLMFullResponseStartFrame,
    LLMRunFrame,
    TranscriptionFrame,
    TTSSpeakFrame,
    UserStartedSpeakingFrame,
    UserStoppedSpeakingFrame,
)
from pipecat.pipeline.pipeline import Pipeline
from pipecat.pipeline.worker import PipelineParams, PipelineWorker
from pipecat.processors.aggregators.llm_context import LLMContext
from pipecat.processors.frame_processor import FrameDirection, FrameProcessor
from pipecat.processors.aggregators.llm_response_universal import (
    LLMContextAggregatorPair,
    LLMUserAggregatorParams,
)
from pipecat.runner.types import RunnerArguments, SmallWebRTCRunnerArguments
from pipecat.services.nvidia.llm import NvidiaLLMService, NvidiaLLMSettings
from pipecat.services.nvidia.stt import AudioChunkIterator, NvidiaSTTService, NvidiaSTTSettings
from pipecat.services.nvidia.tts import NvidiaTTSService, NvidiaTTSSettings
from pipecat.transports.base_transport import TransportParams
from pipecat.transports.smallwebrtc.transport import SmallWebRTCTransport
from pipecat.turns.user_mute import MuteUntilFirstBotCompleteUserMuteStrategy
from pipecat.turns.user_start import TranscriptionUserTurnStartStrategy
from pipecat.turns.user_stop import TurnAnalyzerUserTurnStopStrategy
from pipecat.turns.user_turn_strategies import UserTurnStrategies
from pipecat.workers.runner import WorkerRunner

from . import config, herdr, prompt, tools
from .attention import Attention
from .memory import Memory
from .awake import keep_awake
from .session import Refused, Session
from .speech import speakable
from .watch import POLL_SECS, Activity, Watch, event_text, is_event, picked_text, pressed_text

# The speech recognizer takes 16 kHz. Magpie accepts output rates up to 22050;
# Pipecat's default of 24000 is rejected.
AUDIO_IN_RATE = 16000
AUDIO_OUT_RATE = 22050

# How long a silence makes the turn model look whether the user has finished.
VAD_STOP_SECS = 0.25

# How sure the turn model must be that the user has finished. Pipecat's own
# bar is 0.5, which closed the turn on a pause for thought.
TURN_SURE = 0.75

# How long a silence ends the user's turn when the turn model is not that sure,
# counted from its verdict. At one second, six in ten of the turns it closed
# were followed by more words within three seconds: the model had been right.
TURN_FALLBACK_SECS = 2.0

# A turn that nothing else ended is over after this much silence. That is the
# usual case for a short sentence that woke the call: its words arrive when
# the speaker has already stopped, so the turn model never sees them end.
# Pipecat's default of 5 seconds made "hey spark, send it" slow to answer.
TURN_LAST_RESORT_SECS = 1.2


# How often the call looks whether it has been silent long enough to go on hold.
ATTENTION_TICK_SECS = 0.5

# The streaming recognizer loses the start of a sentence that follows earlier
# speech and a long silence in the same stream: "hey spark, send it" came out
# as "send it" or "bark send it" about half the time, while the same audio at
# the start of a stream was heard right every time. So once the recognizer has
# been quiet for this long after hearing something, it gets a new stream.
FRESH_STREAM_AFTER_SECS = 3.0

# Left to itself the recognizer ends a sentence after about 0.45 s of what it
# hears as silence: at a pause for thought, or inside a word on a loudspeaker.
# The rest then arrives as a fragment that it never finishes. So its own rule
# is set this long (ms), and the stream is ended instead at the moment the
# turn is judged complete (see `FlushingTurnStop`): the final text then comes
# within about 20 ms, whole.
RECOGNIZER_EOU_MS = 2500

# A new recognizer stream starts with this much of the audio just heard. The
# stream is ended a moment after a pause began, when the next word may already
# be under way, and a stream that starts inside a word loses it ("is notes
# done" came out as "Notes done"). No longer than the silence that always
# comes before (`VAD_STOP_SECS`), or the word before the pause is heard twice.
STREAM_LEAD_IN_SECS = 0.25

_STT_MODULE = "pipecat.services.nvidia.stt"


async def _speakable(text: str, _text_type: object) -> str:
    return speakable(text)


def _log_only_what_is_heard() -> None:
    """The speech service logs every sentence it recognizes, also what is said
    in the room while the call is on hold. Those lines are left out; the words
    that are passed on are logged by `HeardSTT`."""

    def keep(record) -> bool:
        return not (record["name"] == _STT_MODULE and "Transcription: [" in record["message"])

    logger.remove()
    logger.add(sys.stderr, level="TRACE" if {"-v", "--verbose"} & set(sys.argv) else "DEBUG", filter=keep)


class SureTurn(LocalSmartTurnAnalyzerV3):
    """The turn model, with our own bar for "the user has finished"."""

    def _predict_endpoint(self, audio_array):
        result = super()._predict_endpoint(audio_array)
        result["prediction"] = 1 if result["probability"] > TURN_SURE else 0
        logger.debug(f"Turn model: {result['probability']:.2f}")
        return result


class HeardSTT(NvidiaSTTService):
    """The speech service, passing on only what the call is listening to.

    Recognized words that `Attention` drops never leave this processor, so
    they reach neither the model nor the page's captions.
    """

    def __init__(self, attention: Attention, log_unheard: bool = False, **kwargs):
        super().__init__(**kwargs)
        self._attention = attention
        self._log_unheard = log_unheard
        # When the recognizer last produced words in its current stream; None in a stream that has heard nothing yet.
        self._words_at: float | None = None
        # Whether the current stream holds speech. A short answer ("yes") is
        # over before the recognizer has produced a word of it.
        self._spoken = False
        # The audio of the last moments, as (bytes) chunks: the lead-in of the next stream.
        self._recent: deque[bytes] = deque()
        self._recent_bytes = 0

    async def run_stt(self, audio: bytes):
        self._recent.append(audio)
        self._recent_bytes += len(audio)
        limit = int(STREAM_LEAD_IN_SECS * self.sample_rate) * 2  # 16-bit mono
        while self._recent_bytes - len(self._recent[0]) >= limit:
            self._recent_bytes -= len(self._recent.popleft())
        async for frame in super().run_stt(audio):
            yield frame

    async def _handle_vad_user_started_speaking(self, frame):
        await super()._handle_vad_user_started_speaking(frame)
        self._spoken = True

    async def fresh_stream_when_quiet(self) -> None:
        """Start a new recognizer stream once the current one has heard something and then gone quiet."""
        while True:
            await asyncio.sleep(ATTENTION_TICK_SECS)
            quiet = self._words_at is not None and time.monotonic() - self._words_at >= FRESH_STREAM_AFTER_SECS
            if quiet and not self._user_speaking:  # never in the middle of a sentence
                self._words_at = None
                await self._fresh_stream()

    async def flush(self) -> bool:
        """Have the recognizer hand over, now, the final text of what it has
        heard. False when it has heard no speech since the last time."""
        if self._words_at is None and not self._spoken:
            return False
        self._words_at = None
        await self._fresh_stream()
        return True

    async def _fresh_stream(self) -> None:
        """End the recognizer's stream and start another. Audio goes to the new
        one from this moment, so nothing is lost. The old stream ends by itself
        when it reads the end of its queue. (Pipecat's own reconnect leaves the
        old stream reading from the same queue as the new one.)"""
        old = self._audio_iterator
        if old is None or old.closed:
            return
        self._spoken = False
        self._audio_iterator = fresh = AudioChunkIterator(self.get_event_loop())
        for chunk in self._recent:
            await fresh.put(chunk)
        await old.close()
        self._thread_task = self.create_task(self._thread_task_handler())
        logger.debug("Recognizer: fresh stream")

    async def push_frame(self, frame: Frame, direction: FrameDirection = FrameDirection.DOWNSTREAM):
        if isinstance(frame, (TranscriptionFrame, InterimTranscriptionFrame)):
            # Final text comes as a stream ends; only words still being heard count for the next restart.
            if isinstance(frame, InterimTranscriptionFrame):
                self._words_at = time.monotonic()
            text = self._attention.heard(frame.text)
            if text is None:
                if self._log_unheard and isinstance(frame, TranscriptionFrame):
                    logger.debug(f"Not heard: [{frame.text}]")
                return
            frame.text = text
            if isinstance(frame, TranscriptionFrame):
                logger.debug(f"Heard: [{text}]")
        await super().push_frame(frame, direction)


class FlushingTurnStop(TurnAnalyzerUserTurnStopStrategy):
    """Ends the user's turn as Pipecat's strategy does, but asks the recognizer
    for its final text the moment the turn is judged complete, instead of
    waiting for the recognizer to end the sentence by its own rule."""

    def __init__(self, flush, **kwargs):
        super().__init__(**kwargs)
        self._flush = flush
        self._flushed = False

    @property
    def decision_scheduled(self) -> bool:
        # After "not finished", the turn model's own silence rule ends the
        # turn, and the last resort (`TURN_LAST_RESORT_SECS`) waits for it.
        return self._turn_analyzer.speech_triggered

    async def handle_user_turn_started(self):
        # Words start a turn. When they are the final text asked for below, of
        # an answer that was over before the recognizer produced a word, the
        # turn they start has already been judged complete.
        complete = self._flushed and self._turn_complete
        await super().handle_user_turn_started()
        self._flushed = self._turn_complete = complete

    async def _discard_pending_end_of_turn(self):
        self._flushed = False
        await super()._discard_pending_end_of_turn()

    async def _maybe_report_user_turn_stopped(self):
        if self._turn_complete and not self._flushed:
            self._flushed = True
            if await self._flush():
                return  # the final text arrives in a moment and brings us back here
        await super()._maybe_report_user_turn_stopped()


class TurnGate(FrameProcessor):
    """Sits between the user aggregator and the model.

    A context travelling downstream here opens a turn: the user's, or one the
    service opened itself with news about an agent (see watch.py). The session
    counts the user's turns, because what the model proposed or read can only
    be acted on after the user has spoken again. This processor also notes who
    is speaking, for the watcher.
    """

    def __init__(self, session: Session, activity: Activity):
        super().__init__()
        self._session = session
        self._activity = activity

    async def process_frame(self, frame: Frame, direction: FrameDirection) -> None:
        await super().process_frame(frame, direction)
        activity = self._activity
        if isinstance(frame, UserStartedSpeakingFrame):
            activity.user_speaking = True
            activity.run_over()  # talking over a reply ends it
            self._session.stop_countdown()  # and a message about to go out waits
        elif isinstance(frame, UserStoppedSpeakingFrame):
            activity.user_speaking = False
            activity.touch()
        elif isinstance(frame, BotStartedSpeakingFrame):
            activity.bot_speaking = True
            activity.touch()
        elif isinstance(frame, BotStoppedSpeakingFrame):
            activity.bot_speaking = False
            activity.touch()
        elif isinstance(frame, LLMContextFrame) and direction == FrameDirection.DOWNSTREAM:
            messages = frame.context.get_messages()
            if messages and is_event(messages[-1]):
                self._session.service_spoke()
            else:
                self._session.user_spoke()
            activity.run_started()
        await self.push_frame(frame, direction)


class Pulse(FrameProcessor):
    """Sits after the model and notes when it is producing a reply."""

    def __init__(self, activity: Activity):
        super().__init__()
        self._activity = activity

    async def process_frame(self, frame: Frame, direction: FrameDirection) -> None:
        await super().process_frame(frame, direction)
        if isinstance(frame, LLMFullResponseStartFrame):
            self._activity.run_started()
        elif isinstance(frame, (LLMFullResponseEndFrame, TTSSpeakFrame)):
            self._activity.run_over()
        await self.push_frame(frame, direction)


async def bot(runner_args: RunnerArguments) -> None:
    """Run one call. The Pipecat runner calls this for each connection."""
    if not isinstance(runner_args, SmallWebRTCRunnerArguments):
        raise TypeError(f"Unsupported transport: {type(runner_args).__name__}")
    cfg = config.load()
    _log_only_what_is_heard()
    attention = Attention(cfg.name, cfg.hold_after, cfg.name_also)

    transport = SmallWebRTCTransport(
        params=TransportParams(
            audio_in_enabled=True,
            audio_in_sample_rate=AUDIO_IN_RATE,
            audio_out_enabled=True,
            audio_out_sample_rate=AUDIO_OUT_RATE,
            audio_out_10ms_chunks=5,
        ),
        webrtc_connection=runner_args.webrtc_connection,
    )

    stt = HeardSTT(
        attention,
        log_unheard=cfg.log_unheard,
        api_key=cfg.llm_api_key,
        server=cfg.asr_server,
        use_ssl=False,
        model_function_map={"function_id": "", "model_name": cfg.asr_model},
        settings=NvidiaSTTSettings(automatic_punctuation=True),
        stop_history=-1,
        stop_history_eou=RECOGNIZER_EOU_MS,
    )

    llm_settings = NvidiaLLMSettings(model=cfg.llm_model)
    if cfg.llm_extra:
        llm_settings.extra = cfg.llm_extra
    llm = NvidiaLLMService(api_key=cfg.llm_api_key, base_url=cfg.llm_base_url, settings=llm_settings)

    tts = NvidiaTTSService(
        api_key=cfg.llm_api_key,
        server=cfg.tts_server,
        use_ssl=False,
        model_function_map={"function_id": "", "model_name": cfg.tts_model},
        settings=NvidiaTTSSettings(voice=cfg.tts_voice),
        text_transforms=[("*", _speakable)],
    )

    # The user's notes are read when the call starts; a change made in the call
    # reaches the model through the tool's own result.
    memory = Memory(cfg.memory_file) if cfg.memory_file else None
    context = LLMContext(
        [{"role": "system", "content": prompt.system(cfg.name, memory.notes() if memory else None)}],
        tools=tools.schema(attention.enabled, memory is not None),
    )
    session = Session(cfg)
    watch, activity = Watch(), Activity()
    tools.register(llm, cfg, session, watch, attention, memory)
    user_aggregator, assistant_aggregator = LLMContextAggregatorPair(
        context,
        user_params=LLMUserAggregatorParams(
            vad_analyzer=SileroVADAnalyzer(params=VADParams(stop_secs=VAD_STOP_SECS)),
            # The user is not heard until the greeting has played.
            user_mute_strategies=[MuteUntilFirstBotCompleteUserMuteStrategy()],
            # A turn without recognized words is left alone: the model has
            # nothing to answer, and asked anyway it makes something up.
            empty_user_turn=None,
            user_turn_stop_timeout=TURN_LAST_RESORT_SECS,
            user_turn_strategies=UserTurnStrategies(
                # Only recognized words start a turn. With voice activity as
                # the trigger, a cough or the service's own voice from the
                # loudspeaker cancelled the reply that was being made.
                start=[TranscriptionUserTurnStartStrategy()],
                stop=[
                    FlushingTurnStop(
                        stt.flush,
                        turn_analyzer=SureTurn(params=SmartTurnParams(stop_secs=TURN_FALLBACK_SECS)),
                        wait_for_transcript=True,
                    )
                ]
            ),
        ),
    )

    pipeline = Pipeline(
        [
            transport.input(),
            stt,
            user_aggregator,
            TurnGate(session, activity),
            llm,
            Pulse(activity),
            tts,
            transport.output(),
            assistant_aggregator,
        ]
    )
    task = PipelineWorker(
        pipeline,
        params=PipelineParams(
            audio_in_sample_rate=AUDIO_IN_RATE,
            audio_out_sample_rate=AUDIO_OUT_RATE,
            enable_metrics=True,
        ),
        # A call that can go on hold is meant to stay open through long silences.
        # A phone that is gone is still noticed: its page stops pinging.
        idle_timeout_secs=None if attention.enabled else runner_args.pipeline_idle_timeout_secs,
    )

    # The greeting starts once both the pipeline and the page are ready.
    ready = {"client": False, "pipeline": False, "greeted": False, "tasks": set()}

    async def greet_when_ready() -> None:
        if ready["greeted"] or not (ready["client"] and ready["pipeline"]):
            return
        ready["greeted"] = True
        context.add_message({"role": "user", "content": prompt.GREETING})
        activity.run_started()
        await task.queue_frames([LLMRunFrame()])
        if cfg.announce:
            ready["watcher"] = asyncio.create_task(watch_agents())
        if attention.enabled:
            ready["holder"] = asyncio.create_task(hold_when_silent())
        ready["refresher"] = asyncio.create_task(stt.fresh_stream_when_quiet())

    async def hold_when_silent() -> None:
        """Go on hold once nobody has spoken and nothing was on its way for long enough."""
        while True:
            await asyncio.sleep(ATTENTION_TICK_SECS)
            if attention.awake and activity.idle_secs(time.monotonic()) >= attention.hold_after:
                attention.hold("silence")

    async def watch_agents() -> None:
        """Say, unasked, when an agent finishes or needs a decision."""
        while True:
            await asyncio.sleep(POLL_SECS)
            try:
                agents = await herdr.list_agents(cfg)
            except herdr.HerdrError as err:
                logger.warning(f"Watching agents failed: {err.code}")
                continue
            now = time.monotonic()
            watch.update(agents, now)
            session.agents_now(agents)
            if not activity.quiet(now) or session.waiting(now):
                continue
            event = watch.ready(now)
            if event is None:
                continue
            logger.info(f"Announcing: {event.agent.name} {event.kind}")
            waiting_for = session.before_news(blocked=event.kind == "blocked")
            # The user can answer the news without saying the name first.
            attention.wake("news")
            context.add_message({"role": "user", "content": event_text(event, waiting_for)})
            activity.run_started()
            await task.queue_frames([LLMRunFrame()])

    # The page's call bar: it is told what is waiting on the user, and its
    # buttons come back as client messages.
    async def show_screen() -> None:
        listening = {"awake": attention.awake, "wake_phrase": attention.phrase} if attention.enabled else {}
        await task.rtvi.send_server_message({"kind": "screen", **session.screen(), **listening})

    def screen_changed() -> None:
        if ready["client"]:
            ready["tasks"].add(shown := asyncio.create_task(show_screen()))
            shown.add_done_callback(ready["tasks"].discard)

    def attention_changed() -> None:
        # The silence that counts toward the next hold starts now.
        if attention.awake:
            activity.touch()
        screen_changed()

    session.on_change = screen_changed
    session.on_sent = watch.sent
    attention.on_change = attention_changed

    @task.rtvi.event_handler("on_client_message")
    async def on_client_message(rtvi, message):
        """The call bar: a button that sends or drops the waiting message or
        answers an agent, the auto-send switch, a tap that wakes the call or
        puts it on hold, or the agent the user turned to."""
        data = message.data if isinstance(message.data, dict) else {}
        try:
            if message.type == "auto_send":
                session.set_auto_send(data.get("on") is True)
                logger.info(f"Auto-send {'on' if session.auto_send else 'off'}")
                await rtvi.send_server_response(message, {})
                return
            if message.type == "attention":
                # A tap on the call bar: listen, or stop listening.
                if data.get("awake") is True:
                    attention.wake("tap")
                else:
                    attention.hold("tap")
                await rtvi.send_server_response(message, {})
                return
            if message.type == "focus":
                # The page shows another pane. If it is an agent, the call is now on it.
                agents = await herdr.list_agents(cfg)
                session.numbered(agents)
                agent = herdr.by_pane(agents, str(data.get("pane_id", "")))
                if agent is not None and session.turn_to(agent) and ready["greeted"]:
                    # The model is told, so that "it" means this agent from now on. It does not answer.
                    context.add_message({"role": "user", "content": picked_text(agent.name)})
                await rtvi.send_server_response(message, {})
                return
            if message.type == "send":
                said = await session.send(by_user=True)
            elif message.type == "drop":
                said = session.drop_draft()
            elif message.type == "answer":
                said = await session.answer(str(data.get("agent", "")), str(data.get("choice", "")), "", by_user=True)
            else:
                await rtvi.send_error_response(message, "Unknown request")
                return
        except Refused as why:
            await rtvi.send_error_response(message, str(why))
            return
        except herdr.HerdrError as err:
            logger.warning(f"herdr failed: {err.code}: {err}")
            await rtvi.send_error_response(message, f"herdr reported: {err.code.replace('_', ' ')}")
            return
        logger.info(f"Button {message.type}: {said}")
        await rtvi.send_server_response(message, {"said": said})
        # The model is told too: without this it takes a later "yes" as the
        # answer to a read-back that the button has already answered.
        context.add_message({"role": "user", "content": pressed_text(message.type)})
        # A press answers what was being read out, so that stops. The outcome
        # is spoken, which also puts it in the conversation for the model.
        await task.queue_frames([InterruptionFrame(), TTSSpeakFrame(said)])

    @task.event_handler("on_pipeline_started")
    async def on_pipeline_started(_worker, _frame):
        ready["pipeline"] = True
        await greet_when_ready()

    @task.rtvi.event_handler("on_client_ready")
    async def on_client_ready(_rtvi):
        ready["client"] = True
        await show_screen()
        await greet_when_ready()

    @transport.event_handler("on_client_disconnected")
    async def on_client_disconnected(_transport, _client):
        logger.info("Call ended")
        for name in ("watcher", "holder", "refresher"):
            if ready.get(name):
                ready[name].cancel()
        await task.cancel()

    logger.info(f"Call started (model={cfg.llm_model}, session={cfg.herdr_session or 'default'})")
    runner = WorkerRunner(handle_sigint=runner_args.handle_sigint)
    await runner.add_workers(task)
    try:
        with keep_awake(cfg.keep_awake):
            await runner.run()
    finally:
        for name in ("watcher", "holder", "refresher"):
            if ready.get(name):
                ready[name].cancel()
