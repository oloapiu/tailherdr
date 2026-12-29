"""One call: audio in, speech to text, one model with tools, text to speech, audio out.

The layout follows the "generic" example of NVIDIA's nemotron-voice-agent
blueprint, which drives the same speech services with stock Pipecat classes.
"""

from __future__ import annotations

import asyncio
import time

from loguru import logger
from pipecat.audio.turn.smart_turn.base_smart_turn import SmartTurnParams
from pipecat.audio.turn.smart_turn.local_smart_turn_v3 import LocalSmartTurnAnalyzerV3
from pipecat.audio.vad.silero import SileroVADAnalyzer
from pipecat.audio.vad.vad_analyzer import VADParams
from pipecat.frames.frames import (
    BotStartedSpeakingFrame,
    BotStoppedSpeakingFrame,
    Frame,
    InterruptionFrame,
    LLMContextFrame,
    LLMFullResponseEndFrame,
    LLMFullResponseStartFrame,
    LLMRunFrame,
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
from pipecat.services.nvidia.stt import NvidiaSTTService, NvidiaSTTSettings
from pipecat.services.nvidia.tts import NvidiaTTSService, NvidiaTTSSettings
from pipecat.transports.base_transport import TransportParams
from pipecat.transports.smallwebrtc.transport import SmallWebRTCTransport
from pipecat.turns.user_mute import MuteUntilFirstBotCompleteUserMuteStrategy
from pipecat.turns.user_start import TranscriptionUserTurnStartStrategy
from pipecat.turns.user_stop import TurnAnalyzerUserTurnStopStrategy
from pipecat.turns.user_turn_strategies import UserTurnStrategies
from pipecat.workers.runner import WorkerRunner

from . import config, herdr, prompt, tools
from .session import Refused, Session
from .speech import speakable
from .watch import POLL_SECS, Activity, Watch, event_text, is_event, picked_text

# The speech recognizer takes 16 kHz. Magpie accepts output rates up to 22050;
# Pipecat's default of 24000 is rejected.
AUDIO_IN_RATE = 16000
AUDIO_OUT_RATE = 22050

# How long a silence ends the user's turn when the turn model is unsure.
TURN_FALLBACK_SECS = 1.0


async def _speakable(text: str, _text_type: object) -> str:
    return speakable(text)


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

    stt = NvidiaSTTService(
        api_key=cfg.llm_api_key,
        server=cfg.asr_server,
        use_ssl=False,
        model_function_map={"function_id": "", "model_name": cfg.asr_model},
        settings=NvidiaSTTSettings(automatic_punctuation=True),
        stop_history=320,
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

    context = LLMContext([{"role": "system", "content": prompt.SYSTEM}], tools=tools.SCHEMA)
    session = Session(cfg)
    watch, activity = Watch(), Activity()
    tools.register(llm, cfg, session, watch)
    user_aggregator, assistant_aggregator = LLMContextAggregatorPair(
        context,
        user_params=LLMUserAggregatorParams(
            vad_analyzer=SileroVADAnalyzer(params=VADParams(stop_secs=0.2)),
            # The user is not heard until the greeting has played.
            user_mute_strategies=[MuteUntilFirstBotCompleteUserMuteStrategy()],
            # A turn without recognized words is left alone: the model has
            # nothing to answer, and asked anyway it makes something up.
            empty_user_turn=None,
            user_turn_strategies=UserTurnStrategies(
                # Only recognized words start a turn. With voice activity as
                # the trigger, a cough or the service's own voice from the
                # loudspeaker cancelled the reply that was being made.
                start=[TranscriptionUserTurnStartStrategy()],
                stop=[
                    TurnAnalyzerUserTurnStopStrategy(
                        turn_analyzer=LocalSmartTurnAnalyzerV3(params=SmartTurnParams(stop_secs=TURN_FALLBACK_SECS)),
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
        idle_timeout_secs=runner_args.pipeline_idle_timeout_secs,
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
            # A yes after this news must not reach an older question.
            session.drop()
            context.add_message({"role": "user", "content": event_text(event)})
            activity.run_started()
            await task.queue_frames([LLMRunFrame()])

    # The page's call bar: it is told what is waiting on the user, and its
    # buttons come back as client messages.
    async def show_screen() -> None:
        await task.rtvi.send_server_message({"kind": "screen", **session.screen()})

    def screen_changed() -> None:
        if ready["client"]:
            ready["tasks"].add(shown := asyncio.create_task(show_screen()))
            shown.add_done_callback(ready["tasks"].discard)

    session.on_change = screen_changed

    @task.rtvi.event_handler("on_client_message")
    async def on_client_message(rtvi, message):
        """The call bar: a button that sends or drops the waiting message or
        answers an agent, the auto-send switch, or the agent the user turned to."""
        data = message.data if isinstance(message.data, dict) else {}
        try:
            if message.type == "auto_send":
                session.set_auto_send(data.get("on") is True)
                logger.info(f"Auto-send {'on' if session.auto_send else 'off'}")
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
        if ready.get("watcher"):
            ready["watcher"].cancel()
        await task.cancel()

    logger.info(f"Call started (model={cfg.llm_model}, session={cfg.herdr_session or 'default'})")
    runner = WorkerRunner(handle_sigint=runner_args.handle_sigint)
    await runner.add_workers(task)
    try:
        await runner.run()
    finally:
        if ready.get("watcher"):
            ready["watcher"].cancel()
