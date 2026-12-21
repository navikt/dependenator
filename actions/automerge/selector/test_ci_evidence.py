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

    def test_consumer_jobs_and_steps_are_reported_without_free_text(self):
        def job(i, name, *steps):
            return dict(self.job, id=i, name=name, steps=[
                dict(number=n, name=step, status="completed", conclusion="success")
                for n, step in enumerate(steps, 1)])
        npm = job(11, "Node and packed npm consumer", "Run pnpm check:contracts",
                  "Run pnpm test", "Run pnpm pack:check", "secret")
        jvm = "Check library and staged Maven consumer"
        self.jobs = [npm, job(12, "JVM consumer on Java 21", jvm), job(13, "JVM consumer on Java 25", jvm),
                     job(14, "JVM consumer on Java 21 secret", jvm)]
        results = self.collect()
        self.assertEqual([r["kind"] for r in results], ["node_consumer", "java_21_consumer", "java_25_consumer"])
        self.assertEqual([s["kind"] for r in results for s in r["steps"]],
                         ["contracts", "pnpm_test", "pnpm_pack_check", "staged_maven_consumer", "staged_maven_consumer"])
        npm["steps"][2]["conclusion"] = "skipped"
        self.jobs[1]["steps"][0]["conclusion"] = "failure"
        self.jobs[2]["head_sha"] = "c" * 40
        results = self.collect()
        self.assertEqual(len(results), 2)
        self.assertEqual(len(results[0]["steps"]), 2)
        self.assertNotIn("steps", results[1])
        self.assertNotIn("secret", json.dumps(results))

    def test_push_cannot_claim_a_test_merge(self):
        self.run.update(event="push", pull_requests=[])
        self.assertNotIn("log", self.collect()[0])
        self.assertEqual(ci.log_summary(LOG.replace(MERGE, HEAD), HEAD, None)["checkout"], "head")

    def test_build_is_job_status_only(self):
        self.jobs = [dict(self.job, id=i, name=name) for i, name in enumerate(
            ["build", "Build and deploy", "Analyze build", "Rebuild"], 11)]
        self.assertEqual(self.collect(), [
            dict(event="pull_request", kind="build", url="https://github.com/team/app/actions/runs/10/job/11")
        ])
        self.assertFalse(any(p.endswith("/logs") for p in self.requests))

    def test_completed_consumer_step_is_distinct_from_job_kind_and_checkout_log(self):
        step = dict(number=13, status="completed", conclusion="success")
        self.job.update(name="Lint / Typecheck / Test (Node)", steps=[
            dict(step, name="Verify packed sample-ui consumer"),
            dict(step, number=14, name="Test packed @example/lib consumer"),
        ])
        self.jobs.append(dict(self.job, id=12, name="private", steps=[
            dict(step, name="Verify packed consumer"),
        ]))
        steps = [dict(kind="packed_consumer", number=n, conclusion="success") for n in (13, 14)]
        self.assertEqual(self.collect(), [
            dict(event="pull_request", kind="test", steps=steps,
                 url="https://github.com/team/app/actions/runs/10/job/11"),
            dict(event="pull_request", kind="other", steps=steps[:1],
                 url="https://github.com/team/app/actions/runs/10/job/12"),
        ])
        self.assertFalse(any(p.endswith("/logs") for p in self.requests))

    def test_job_name_unfinished_or_failed_step_cannot_supply_consumer_evidence(self):
        step = dict(name="Verify packed sample-ui consumer", number=13, status="completed", conclusion="success")
        self.job.update(name=step["name"], steps=[])
        self.assertEqual(self.collect(), [])
        self.job.update(name="Build")
        for change in (dict(conclusion="skipped"), dict(conclusion="failure"), dict(status="in_progress"),
                       dict(number=True), dict(number=0), dict(number="13"), dict(name=None),
                       dict(name="Skip verify packed consumer"), dict(name=step["name"] + "\nprivate")):
            with self.subTest(change=change):
                self.job.update(steps=[dict(step, **change)])
                self.assertNotIn("steps", self.collect()[0])
        self.job.update(steps=[step])
        for change in (dict(head_sha=MERGE), dict(run_id=9), dict(run_attempt=1), dict(conclusion="failure")):
            with self.subTest(change=change), patch.dict(self.job, change):
                self.assertEqual(self.collect(), [])

    def test_shards_do_not_hide_consumer_or_displace_the_single_smoke_log(self):
        self.jobs += [dict(self.job, id=i, name="E2E") for i in range(12, 20)]
        steps = [dict(name="Verify packed consumer", status="completed", conclusion="success", number=i)
                 for i in range(1, 10)]
        self.jobs.append(dict(self.job, id=21, name="build", steps=steps))
        items = self.collect()
        self.assertEqual(len(items), 6)
        self.assertEqual(items[0]["log"]["playwright_passed"], 8)
        self.assertEqual(items[1]["kind"], "build")
        self.assertEqual([step["number"] for step in items[1]["steps"]], [1, 2, 3])
        self.assertEqual([p for p in self.requests if p.endswith("/logs")], ["actions/jobs/11/logs"])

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
