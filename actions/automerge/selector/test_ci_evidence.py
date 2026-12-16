import importlib.util
import io
import json
import unittest
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("ci", Path(__file__).with_name("ci-evidence.py"))
ci = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ci)

REPO, HEAD, MERGE = "team/app", "a" * 40, "b" * 40
LOG = f"""2026-01-01T08:00:00.000Z [command]/usr/bin/git log -1 --format=%H
2026-01-01T08:00:00.100Z {MERGE}
untrusted output \x1b[33m
 Container app-postgres Healthy
Running 8 tests using 1 worker
  8 passed (23.6s)
"""


class EvidenceTests(unittest.TestCase):
    def setUp(self):
        repo = {"full_name": REPO}
        self.pull = dict(number=9, state="open", user={"login": "dependabot[bot]"},
                         head=dict(sha=HEAD, ref="dependabot/npm", repo=repo),
                         base=dict(repo=repo), merge_commit_sha=MERGE)
        green = dict(head_sha=HEAD, status="completed", conclusion="success", run_attempt=2)
        self.run = dict(**green, id=10, event="pull_request", workflow_id=3,
                        repository=repo, head_repository=repo, head_branch="dependabot/npm",
                        pull_requests=[dict(number=9, head=dict(sha=HEAD))])
        self.job = dict(**green, id=11, run_id=10, name="Full-chain smoke: untrusted")
        self.jobs = [self.job]
        self.runs = [self.run]
        self.requests = []

    def request(self, repo, path):
        self.assertEqual(repo, REPO)
        self.requests.append(path)
        return {
            "pulls/9": json.dumps(self.pull),
            f"actions/runs?head_sha={HEAD}&per_page=30": json.dumps({"workflow_runs": self.runs}),
            "actions/runs/10/attempts/2/jobs?per_page=40": json.dumps({"jobs": self.jobs}),
            "actions/jobs/11/logs": getattr(self, "log", LOG),
            f"git/commits/{MERGE}": json.dumps(getattr(self, "commit", {})),
        }[path]

    def collect(self):
        with patch.object(ci, "fetch", side_effect=self.request):
            return ci.evidence(REPO, "9", HEAD)

    def test_only_verified_job_and_structured_log_fields(self):
        self.jobs += [dict(self.job, id=12, name="Test (Kotlin)"), dict(self.job, id=13, name="Analyze (Java/Kotlin)")]
        self.assertEqual(self.collect(), [
            dict(event="pull_request", kind="smoke", url="https://github.com/team/app/actions/runs/10/job/11",
                 log=dict(checkout="test_merge", sha=MERGE, playwright_passed=8, postgres_healthy=True)),
            dict(event="pull_request", kind="kotlin", url="https://github.com/team/app/actions/runs/10/job/12"),
        ])
        self.assertEqual(len(self.requests), 4)

    def test_push_cannot_claim_a_test_merge(self):
        self.run.update(event="push", pull_requests=[])
        self.assertNotIn("log", self.collect()[0])
        self.assertEqual(ci.log_summary(LOG.replace(MERGE, HEAD), HEAD, None)["checkout"], "head")

    def test_main_moved_but_the_same_head_was_tested_on_an_earlier_base(self):
        self.pull["merge_commit_sha"] = "c" * 40
        self.commit = dict(sha=MERGE, parents=[dict(sha="d" * 40), dict(sha=HEAD)])
        self.assertNotIn("log", self.collect()[0])
        self.log = f" * [new ref] {MERGE} -> pull/9/merge\n" + LOG
        self.assertEqual(self.collect()[0]["log"]["checkout"], "previous_test_merge")
        self.commit["parents"][1]["sha"] = "e" * 40
        self.assertNotIn("log", self.collect()[0])

    def test_invalid_and_stale_references_do_not_fetch_logs(self):
        for item, variants in [
            (self.pull, [dict(state="closed"), dict(number=10), dict(head=dict(self.pull["head"], sha=MERGE)),
                         dict(base={"repo": {"full_name": "other/app"}})]),
            (self.run, [dict(id="../../"), dict(head_sha=MERGE), dict(event="pull_request_target"),
                        dict(head_repository={"full_name": "other/app"}), dict(head_branch="main"),
                        dict(pull_requests=[]), dict(pull_requests=[dict(number=5, head=dict(sha=HEAD))])]),
            (self.job, [dict(id=True), dict(run_id=3), dict(head_sha=MERGE), dict(run_attempt=1),
                        dict(status="waiting"), dict(conclusion="failure"), dict(conclusion="skipped")]),
        ]:
            for change in variants:
                with self.subTest(change=change), patch.dict(item, change):
                    self.assertEqual(self.collect(), [])
        self.runs.insert(0, dict(self.run, id=15, conclusion="failure"))
        self.assertEqual(self.collect(), [])
        self.assertFalse(any(p.endswith("/logs") for p in self.requests))

    def test_no_ambiguous_counts_or_unrelated_checkout(self):
        for log in (LOG.replace(MERGE, "c" * 40), LOG.replace("8 passed", "7 passed"),
                    LOG + LOG, LOG + "8 passed (34s)", LOG.replace("8 tests", "0 tests"),
                    LOG.replace("git log", "anything"), LOG.replace("8 passed", "100000 passed")):
            self.assertIsNone(ci.log_summary(log, HEAD, MERGE))
        summary = ci.log_summary(LOG.replace("Healthy", "Starting"), HEAD, MERGE)
        self.assertNotIn("postgres_healthy", summary)

    def test_invalid_arguments_and_api_failure_return_no_data(self):
        with patch.object(ci, "fetch") as get:
            for args in (("a/..", "9", HEAD), (REPO, "9/", HEAD), (REPO, "9", "x" * 40)):
                self.assertEqual(ci.evidence(*args), [])
            get.assert_not_called()
            get.side_effect = OSError("untrusted")
            with patch.dict("os.environ", REPO=REPO, PR_NUMBER="9", HEAD_SHA=HEAD), \
                    patch("sys.stdout", new_callable=io.StringIO) as out:
                ci.main()
                self.assertEqual(json.loads(out.getvalue()), dict(head_sha=HEAD, jobs=[]))

    @patch("subprocess.Popen")
    def test_oversized_log_never_reaches_the_parser(self, popen):
        process = popen.return_value.__enter__.return_value
        process.stdout.read.return_value = b"x" * (ci.MAX_BYTES + 1)
        with patch.object(ci.subprocess, "check_output", return_value=b"--allow-escape-sequences"), self.assertRaises(ValueError):
            ci.fetch(REPO, "actions/jobs/11/logs")
        process.stdout.read.assert_called_once_with(ci.MAX_BYTES + 1)
        self.assertEqual(popen.call_args.kwargs["stdout"], ci.subprocess.PIPE)
        self.assertEqual(popen.call_args.kwargs["stderr"], ci.subprocess.DEVNULL)


if __name__ == "__main__":
    unittest.main()
