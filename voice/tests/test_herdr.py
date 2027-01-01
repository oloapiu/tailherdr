from tailherdr_voice.herdr import Agent, find_agent, spoken_names


def agent(name: str) -> Agent:
    return Agent(name=name, pane_id=name, kind="claude", status="idle", workspace=name, cwd="")


def test_names_are_the_workspace_and_numbered_when_shared():
    panes = [{"workspace": "api"}, {"workspace": "web"}, {"workspace": "api"}, {"workspace": "api"}]
    assert spoken_names(panes) == ["api", "web", "api 2", "api 3"]


def test_find_ignores_case_spacing_and_punctuation():
    agents = [agent("webshop"), agent("billing-api")]
    assert find_agent(agents, "Web Shop.").name == "webshop"
    assert find_agent(agents, "billing API").name == "billing-api"


def test_find_accepts_a_unique_partial_name():
    agents = [agent("webshop"), agent("billing-api")]
    assert find_agent(agents, "billing").name == "billing-api"
    assert find_agent(agents, "the web shop agent").name == "webshop"


def test_find_refuses_an_unknown_or_ambiguous_name():
    agents = [agent("api"), agent("api 2"), agent("web")]
    assert find_agent(agents, "docs") is None
    assert find_agent(agents, "") is None
    assert find_agent(agents, "a") is None  # in "api", "api 2" and "web"
    assert find_agent(agents, "api").name == "api"  # an exact name wins over partial ones
    assert find_agent(agents, "api 2").name == "api 2"


def test_a_scrolled_view_is_brought_back_before_it_is_read(monkeypatch):
    import asyncio

    from tailherdr_voice import herdr
    from tailherdr_voice.config import Config

    calls, screens = [], ["old output\n  98   " + herdr.SCROLLED_UP + " ↓\n❯", "the latest reply\n❯"]

    async def run(cfg, args, *, text=False):
        calls.append(args[:2] + args[3:4] if args[1] == "send-text" else args[:2])
        return screens.pop(0) if args[1] == "read" else ""

    monkeypatch.setattr(herdr, "run", run)
    out = asyncio.run(herdr.read_agent(Config(), agent("webshop")))
    assert out == "the latest reply\n❯"
    assert calls == [["pane", "read"], ["pane", "send-text", herdr.CTRL_END], ["pane", "read"]]


def test_a_view_at_the_bottom_is_read_once_and_gets_no_key(monkeypatch):
    import asyncio

    from tailherdr_voice import herdr
    from tailherdr_voice.config import Config

    calls = []

    async def run(cfg, args, *, text=False):
        calls.append(args[1])
        return "the latest reply\n❯"

    monkeypatch.setattr(herdr, "run", run)
    assert asyncio.run(herdr.read_agent(Config(), agent("webshop"))) == "the latest reply\n❯"
    assert calls == ["read"]


def test_only_the_screen_is_read_so_the_agent_is_never_scrolled(monkeypatch):
    import asyncio

    from tailherdr_voice import herdr
    from tailherdr_voice.config import Config

    calls = []

    async def run(cfg, args, *, text=False):
        calls.append(args)
        return "the latest reply\n❯"

    monkeypatch.setattr(herdr, "run", run)
    asyncio.run(herdr.read_agent(Config(), agent("webshop")))
    assert calls[0][calls[0].index("--source") + 1] == "visible" and "--lines" not in calls[0]
