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
