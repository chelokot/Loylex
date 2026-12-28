import asyncio
import sys
import tempfile
import unittest
from pathlib import Path
from typing import Any
from unittest import mock

sys.path.insert(0, str(Path(__file__).parents[1] / "src/bridge/telegram-account"))
try:
    import client
    from telethon import errors, types
except ModuleNotFoundError as error:
    raise unittest.SkipTest("install src/bridge/telegram-account/requirements.txt to run these") from error


class FakeTelegram:
    def __init__(self, answers: list[Any]) -> None:
        self.answers = answers
        self.requests: list[Any] = []

    async def connect(self) -> None:
        return

    async def disconnect(self) -> None:
        return

    async def __call__(self, request: Any) -> Any:
        self.requests.append(request)
        answer = self.answers[len(self.requests) - 1]
        if isinstance(answer, Exception):
            raise answer
        return answer


def say(message: str, delay: int = 0, expect: str | None = None) -> dict[str, Any]:
    return {"method": "messages.sendMessage", "params": {"peer": "@BotFather", "message": message}, "delay": delay, "expect": expect}


class ChainTest(unittest.TestCase):
    def run_chain(self, answers: list[Any], *calls: dict[str, Any], public: bool = False) -> dict[str, Any]:
        self.telegram, self.waits = FakeTelegram(answers), []
        with tempfile.TemporaryDirectory() as account, mock.patch.object(client, "ACCOUNT", Path(account)), \
                mock.patch.object(client, "client", return_value=self.telegram), \
                mock.patch.object(client.asyncio, "sleep", side_effect=self.waited):
            (Path(account) / "app.json").write_text("{}")
            return asyncio.run(client.run({"action": "call", "calls": list(calls), "publicOnly": public}))

    async def waited(self, seconds: int) -> None:
        self.waits.append((seconds, len(self.telegram.requests)))

    def sent(self) -> list[str]:
        return [request.message for request in self.telegram.requests]

    def test_public_lookup_excludes_private_contact_data_before_expect(self) -> None:
        lookup = {**say(""), "method": "contacts.resolveUsername", "params": {"username": "example"}, "expect": "private"}
        outcome = self.run_chain([{"peer": {"user_id": 7}, "users": [{"phone": "private"}]}], lookup, public=True)
        self.assertEqual(outcome["results"], [{"user_id": 7}])
        self.assertIn("Stopped", outcome["stopped"])

    def test_delegated_profile_checks_the_resolved_bot_id_before_writing(self) -> None:
        change = {**say(""), "method": "bots.setBotInfo", "params": {"bot": 7, "lang_code": "", "about": "Game"}}
        with mock.patch.object(FakeTelegram, "get_entity", mock.AsyncMock(return_value=types.User(id=8, bot=True)), create=True):
            outcome = self.run_chain([], change, public=True)
            self.assertIn("unavailable", outcome["stopped"])
            self.assertEqual(self.telegram.requests, [])

    def test_calls_run_in_order_after_their_delays(self) -> None:
        outcome = self.run_chain([types.InputPeerSelf(), True], say("one"), say("two", delay=3))
        self.assertEqual(outcome, {"results": [{"_": "InputPeerSelf"}, True], "stopped": None})
        self.assertEqual((self.sent(), self.waits), (["one", "two"], [(0, 0), (3, 1)]))

    def test_a_missing_expected_text_stops_the_chain_and_keeps_the_results(self) -> None:
        peer = types.InputPhoneContact(client_id=1, phone="1", first_name="Good", last_name="It must end in `bot`")
        outcome = self.run_chain([peer, peer, True], say("one", expect="end in `bot`"), say("two", expect="Done"), say("three"))
        self.assertEqual([len(outcome["results"]), self.sent()], [2, ["one", "two"]])
        self.assertIn("call 2 of 3", outcome["stopped"])

    def test_a_telegram_error_stops_the_chain_and_keeps_the_results(self) -> None:
        outcome = self.run_chain([True, errors.UsernameOccupiedError(None)], say("one"), say("two"), say("three"))
        self.assertEqual((outcome["results"], self.sent()), ([True], ["one", "two"]))
        self.assertIn("call 2 of 3", outcome["stopped"])

    def test_nothing_is_sent_when_a_later_call_does_not_fit_the_schema(self) -> None:
        broken = {**say("two"), "params": {"text": "two"}}
        with self.assertRaises(client.AccountError):
            self.run_chain([True, True], say("one"), broken)
        self.assertEqual(self.sent(), [])


if __name__ == "__main__":
    unittest.main()
