from tailherdr_voice.speech import speakable


def test_a_long_path_is_spoken_as_its_last_name():
    assert speakable("It runs tests in /tmp/build-1000/s/2117/app/notes.") == "It runs tests in notes."
    assert speakable("It edits ~/Repos/shop/src/cart.py and /etc/hosts") == "It edits cart.py and hosts"
    assert speakable("See /srv/www/") == "See www"


def test_other_text_is_left_alone():
    for text in ["Yes or no, and/or maybe.", "On 12/28/2026 at 3/4 speed.", "See https://example.com/a/b for more.", "It reads /etc and src/app/main.py"]:
        assert speakable(text) == text


def test_markup_is_dropped():
    assert speakable("**Done** with `make` <b>now</b>, 3 < 4") == "Done with make b>now/b>, 3 < 4"


def test_a_slash_command_is_spoken_with_its_slash():
    assert speakable("Message for notes: /compact. Send it?") == "Message for notes: slash compact. Send it?"
    assert speakable("either/or and 3/4") == "either/or and 3/4"
