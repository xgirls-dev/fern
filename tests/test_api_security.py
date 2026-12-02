"""Security tests for Fern's localhost HTTP API server."""
from __future__ import annotations

import http.client
import json
import sys
import threading
import unittest
from http.server import ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SCRIPTS = ROOT / "scripts"
if str(SCRIPTS) not in sys.path:
    sys.path.insert(0, str(SCRIPTS))

import api_server  # noqa: E402


class ApiSecurityTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.token = "test-secret-token-0123456789abcdef"

        class AuthHandler(api_server.Handler):
            allow_cors = True
            auth_token = cls.token

            def log_message(self, format: str, *args) -> None:
                pass

        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), AuthHandler)
        cls.port = cls.server.server_address[1]
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls) -> None:
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join(timeout=5)

    def _request(self, method: str, path: str, headers: dict[str, str] | None = None):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        try:
            conn.request(method, path, headers=headers or {})
            response = conn.getresponse()
            body = response.read().decode("utf-8", errors="replace")
            return response.status, dict(response.getheaders()), body
        finally:
            conn.close()

    def test_health_is_accessible_without_token(self) -> None:
        status, _, body = self._request("GET", "/api/health")
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body).get("service"), "fern")

    def test_api_requires_bearer_token_when_configured(self) -> None:
        status, _, _ = self._request("GET", "/api/text/job")
        self.assertEqual(status, 401)

        status, _, _ = self._request("GET", "/api/text/job", {"Authorization": "Bearer wrong"})
        self.assertEqual(status, 401)

        status, _, _ = self._request("GET", "/api/text/job", {"Authorization": f"Bearer {self.token}"})
        self.assertEqual(status, 200)

    def test_rejects_dns_rebinding_host_header(self) -> None:
        status, _, _ = self._request(
            "GET",
            "/api/health",
            {"Host": "attacker.example:8000", "Authorization": f"Bearer {self.token}"},
        )
        self.assertEqual(status, 403)

    def test_rejects_cross_site_and_external_origins(self) -> None:
        status, _, _ = self._request(
            "GET",
            "/api/text/job",
            {"Origin": "https://evil.example", "Authorization": f"Bearer {self.token}"},
        )
        self.assertEqual(status, 403)

        status, _, _ = self._request(
            "GET",
            "/api/text/job",
            {"Sec-Fetch-Site": "cross-site"},
        )
        self.assertEqual(status, 403)

        # Electron packaged file:// windows send Origin: null + Sec-Fetch-Site: cross-site with Bearer token.
        status, _, _ = self._request(
            "GET",
            "/api/text/job",
            {"Origin": "null", "Sec-Fetch-Site": "cross-site", "Authorization": f"Bearer {self.token}"},
        )
        self.assertEqual(status, 200)

    def test_cors_reflects_loopback_origin_never_wildcard(self) -> None:
        status, headers, _ = self._request(
            "OPTIONS",
            "/api/text/job",
            {"Origin": "http://localhost:5173"},
        )
        self.assertEqual(status, 204)
        normalized = {k.lower(): v for k, v in headers.items()}
        self.assertEqual(normalized.get("access-control-allow-origin"), "http://localhost:5173")
        self.assertNotEqual(normalized.get("access-control-allow-origin"), "*")
        self.assertIn("Authorization", normalized.get("access-control-allow-headers", ""))

    def test_tls_ca_bundle_defaults_to_certifi_and_preserves_override(self) -> None:
        env: dict[str, str] = {}
        configured = api_server._configure_tls_ca_bundle(env)
        self.assertIsNotNone(configured)
        self.assertTrue(Path(configured).is_file())
        self.assertEqual(env["SSL_CERT_FILE"], configured)
        self.assertEqual(env["REQUESTS_CA_BUNDLE"], configured)

        custom_env = {"SSL_CERT_FILE": "/custom/ca-bundle.pem"}
        kept = api_server._configure_tls_ca_bundle(custom_env)
        self.assertEqual(kept, "/custom/ca-bundle.pem")
        self.assertEqual(custom_env["SSL_CERT_FILE"], "/custom/ca-bundle.pem")
        self.assertNotIn("REQUESTS_CA_BUNDLE", custom_env)


if __name__ == "__main__":
    unittest.main()
