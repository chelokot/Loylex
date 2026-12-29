import ipaddress
import unittest
from pathlib import Path

CONFIG = Path(__file__).parents[1] / "deploy/host/squid.conf"
BUILT_IN = {
    "all": ("src", ["0.0.0.0/0", "::/0"]),
    "localhost": ("src", ["127.0.0.1/32", "::1/128"]),
    "to_localhost": ("dst", ["127.0.0.0/8", "0.0.0.0/32", "::1/128", "::/128"]),
}
CONTAINERS = "178.18.255.214"


def decision(source: str, destination: str) -> str:
    lines = [line.split() for line in CONFIG.read_text().splitlines() if line and not line.startswith("#")]
    acls = {**BUILT_IN, **{words[1]: (words[2], words[3:]) for words in lines if words[0] == "acl"}}

    def matches(name: str) -> bool:
        kind, values = acls[name.removeprefix("!")]
        if kind not in ("src", "dst"):
            return name.startswith("!")
        address = ipaddress.ip_address(source if kind == "src" else destination)
        found = any(address in ipaddress.ip_network(value) for value in values)
        return found != name.startswith("!")

    return next(words[1] for words in lines if words[0] == "http_access" and all(matches(name) for name in words[2:]))


class SquidAccessTest(unittest.TestCase):
    def test_no_client_reaches_the_host_the_tailnet_or_private_networks(self) -> None:
        for source in (CONTAINERS, "127.0.0.1"):
            for destination in ("127.0.0.1", "::1", CONTAINERS, "100.101.102.103", "fd7a:115c:a1e0::1",
                                "10.89.0.1", "192.168.1.1", "172.17.0.1", "169.254.169.254", "fe80::1"):
                with self.subTest(source=source, destination=destination):
                    self.assertEqual(decision(source, destination), "deny")

    def test_containers_reach_the_internet(self) -> None:
        for destination in ("160.79.104.10", "2607:6bc0::10"):
            with self.subTest(destination=destination):
                self.assertEqual(decision(CONTAINERS, destination), "allow")
        self.assertEqual(decision("203.0.113.9", "160.79.104.10"), "deny")

    def test_anthropic_and_antigravity_domains_relay_through_home_peers(self) -> None:
        text = CONFIG.read_text()
        for domain in (
            ".anthropic.com",
            ".claude.ai",
            ".claude.com",
            ".googleapis.com",
            ".googleusercontent.com",
            "accounts.google.com",
        ):
            with self.subTest(domain=domain):
                self.assertIn(domain, text)
        self.assertIn("cache_peer_access fedora-pc-odesa allow relayed_providers", text)
        self.assertIn("cache_peer_access fedora-laptop-brasov allow relayed_providers", text)
        self.assertIn("always_direct allow !relayed_providers", text)
