import importlib.util
import io
import unittest
from pathlib import Path
from unittest.mock import mock_open, patch

spec = importlib.util.spec_from_file_location("notes", Path(__file__).with_name("flyway-notes.py"))
notes = importlib.util.module_from_spec(spec)
spec.loader.exec_module(notes)

DIFF = '-flyway = "13.13.0"\n+flyway = "13.14.0"'
PAGE = """
<h2>Flyway 13.15.0</h2><p>Later</p>
<h2 id="target">Flyway 13.14.0 (2026-12-10)</h2><h3>Changes</h3>
<ul><li><a href="https://example.org/">Issue</a> &amp; fix<script>hidden</script></li></ul>
<h2>Flyway 13.13.1</h2><p>Intermediate</p>
<h2>Flyway 13.13.0</h2><p>Earlier</p>
"""


class FlywayTests(unittest.TestCase):
    def test_only_matching_upgrades(self):
        self.assertEqual(notes.upgrade(DIFF), ("13.13.0", "13.14.0"))
        self.assertEqual(notes.upgrade('-implementation("org.flywaydb:flyway-core:9.0.9")\n'
                                       '+implementation("org.flywaydb:flyway-core:10.0.0")'),
                         ("9.0.9", "10.0.0"))
        for diff in ("", DIFF.replace("flyway", "other"), DIFF.replace("13.14.0", "13.12.0"),
                     DIFF.replace("13.14.0", "13.13.0"), DIFF.replace("13.14.0", "13.14.0-rc1"),
                     DIFF.replace("\n", "\n@@ -4 +8 @@\n"), DIFF.replace("\n", "\ndiff --git a/x b/x\n"),
                     DIFF + "\n" + DIFF.replace("13.14.0", "13.15.0")):
            with self.subTest(diff=diff), patch.object(notes, "fetch") as get, \
                    patch("sys.stdin", buffer=io.BytesIO(diff.encode())), patch("builtins.open") as write:
                notes.main()
                get.assert_not_called()
                write.assert_not_called()

    @patch("http.client.HTTPSConnection")
    def test_only_fixed_request_and_relevant_sections(self, connect):
        connection = connect.return_value
        response = connection.getresponse.return_value
        response.status, response.read.return_value = 200, PAGE.encode()
        with patch("sys.stdin", buffer=io.BytesIO(DIFF.encode())), patch("sys.argv", ["notes", "out"]), \
                patch("builtins.open", mock_open()) as write:
            notes.main()
        connect.assert_called_once_with("documentation.red-gate.com", timeout=6)
        connection.request.assert_called_once_with(
            "GET", "/flyway/release-notes-and-older-versions/release-notes-for-flyway-engine")
        response.read.assert_called_once_with(2 * 1024 * 1024 + 1)
        write.assert_called_once_with("out", "x", encoding="utf-8")
        result = write().write.call_args.args[0]
        self.assertIn("https://github.com/flyway/flyway/releases/tag/flyway-13.14.0\n", result)
        self.assertNotIn("documentation.red-gate.com", result)
        self.assertIn("Changes\n- Issue & fix\nFlyway 13.13.1\nIntermediate", result)
        self.assertNotRegex(result, "Earlier|Later|example.org|hidden|manuelt")

    @patch("http.client.HTTPSConnection")
    def test_reject_redirect_and_oversized_response(self, connect):
        connection = connect.return_value
        response = connection.getresponse.return_value
        response.status = 302
        self.assertIn("Kunne ikke hente", notes.report(*notes.upgrade(DIFF)))
        connection.request.assert_called_once()
        response.read.assert_not_called()
        response.status = 200
        response.read.return_value = b"a" * (notes.MAX_BYTES + 1)
        self.assertIn("Kunne ikke hente", notes.report(*notes.upgrade(DIFF)))
        response.read.side_effect = TimeoutError("sensitive")
        self.assertNotIn("sensitive", notes.report(*notes.upgrade(DIFF)))

    def test_missing_and_truncated_notes(self):
        with patch.object(notes, "fetch", return_value=PAGE):
            self.assertIn("Mangler", notes.report("13.13.0", "14.0.0"))
            self.assertIn("Mangler", notes.report("12.0.0", "13.14.0"))
            with patch.object(notes, "MAX_CHARS", 10):
                result = notes.report("13.13.0", "13.14.0")
                self.assertIn("avkortet", result)
                self.assertNotIn("Intermediate", result)


if __name__ == "__main__":
    unittest.main()
