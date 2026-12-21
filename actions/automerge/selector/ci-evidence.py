"""Advisory facts about successful jobs. Never expose names or log text to the reviewer."""

import json
import os
import re
import subprocess

SHA = re.compile(r"[a-f0-9]{40}")
CONSUMERS = {
    "Node and packed npm consumer": "node_consumer",
    "JVM consumer on Java 21": "java_21_consumer",
    "JVM consumer on Java 25": "java_25_consumer",
}
KINDS = ("smoke", "e2e", "integration", "kotlin", "gradle", "vitest", "test", *CONSUMERS.values(), "build", "other")
PACKED_CONSUMER = re.compile(
    r"(?:verify|test) packed (?:(?:@[a-z0-9_-]{1,64}/)?[a-z0-9][a-z0-9._-]{0,99} )?consumer",
    re.ASCII | re.IGNORECASE,
)
MAX_BYTES = 1024 * 1024


def fetch(repo, path):
    # gh authenticates to GitHub and handles the job log redirect. Never take a URL
    # from a job, pass credentials in the command line, or persist diagnostic output.
    args = ["timeout", "4s", "gh", "api", "--hostname", "github.com", f"repos/{repo}/{path}"]
    if path.endswith("/logs"):
        # Newer CLI versions reject logs with colours even when piped. No bytes
        # reach a terminal. Older runner images do not have the flag.
        help_text = subprocess.check_output(["gh", "api", "--help"], stderr=subprocess.DEVNULL, timeout=2)
        if b"--allow-escape-sequences" in help_text:
            args.append("--allow-escape-sequences")
    with subprocess.Popen(args, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL) as process:
        raw = process.stdout.read(MAX_BYTES + 1)
        if len(raw) > MAX_BYTES or process.wait() != 0:
            raise ValueError("unavailable")
    return raw.decode("utf-8", errors="replace")


def identifier(value):
    return type(value) is int and 0 < value < 10**18


def green(item, sha):
    return (identifier(item.get("id")) and item.get("head_sha") == sha and
            item.get("status") == "completed" and item.get("conclusion") == "success")


def job_kind(name):
    if name in CONSUMERS:
        return CONSUMERS[name]
    if name.strip().lower() == "build":
        return "build"
    words = set(re.findall(r"[a-z0-9]+", name.lower()))
    if words.intersection(("smoke", "e2e", "vitest", "test", "tests")):
        return next((k for k in KINDS if k in words or k + "s" in words), None)


def successful_steps(job):
    # A step name alone cannot prove what was installed, checked out or tested.
    kind = CONSUMERS.get(job.get("name"))
    known = {}
    if kind == "node_consumer":
        known = {"Run pnpm check:contracts": "contracts", "Run pnpm test": "pnpm_test",
                 "Run pnpm pack:check": "pnpm_pack_check"}
    elif kind:
        known = {"Check library and staged Maven consumer": "staged_maven_consumer"}
    found = []
    for step in job.get("steps") or []:
        if (isinstance(step, dict) and identifier(step.get("number"))
                and step.get("status") == "completed" and step.get("conclusion") == "success"
                and isinstance(step.get("name"), str)):
            label = "packed_consumer" if PACKED_CONSUMER.fullmatch(step["name"]) else known.get(step["name"])
            if not label:
                continue
            found.append(dict(kind=label, number=step["number"], conclusion="success"))
            if len(found) == 3:
                break
    return found


def log_summary(raw, head, merge, prior_merge=None):
    # A PR run's head_sha is not necessarily what actions/checkout checked out.
    # Keep only an unambiguous checkout followed by a single Playwright summary.
    lines = [re.sub(r"^\d{4}-\d\d-\d\dT[\d:.]+Z +", "", s).strip() for s in raw.splitlines()]
    checkouts = [i for i, s in enumerate(lines) if s == "[command]/usr/bin/git log -1 --format=%H"]
    starts = [(i, m[1]) for i, s in enumerate(lines)
              if (m := re.fullmatch(r"Running ([1-9][0-9]{0,4}) tests? using [1-9][0-9]* workers?", s))]
    ends = [(i, m[1]) for i, s in enumerate(lines)
            if (m := re.fullmatch(r"([1-9][0-9]{0,4}) passed \([0-9.]+(?:ms|s|m)\)", s))]
    if len(checkouts) != 1 or len(starts) != 1 or len(ends) != 1:
        return
    pos, (start, total), (end, passed) = checkouts[0] + 1, starts[0], ends[0]
    if not pos < start < end or total != passed:
        return
    sha = lines[pos]
    if not SHA.fullmatch(sha):
        return
    checkout = "head" if sha == head else "test_merge"
    if sha not in (head, merge):
        if not prior_merge or not prior_merge(sha, lines[:pos]):
            return
        checkout = "previous_test_merge"
    summary = {"checkout": checkout, "sha": sha,
               "playwright_passed": int(passed)}
    if any(re.fullmatch(r"Container (?:[\w.-]+[-_])?postgres(?:[-_][0-9]+)? Healthy", s, re.ASCII)
           for s in lines[pos:start]):
        summary["postgres_healthy"] = True
    return summary


def evidence(repo, number, head):
    if (not re.fullmatch(r"[A-Za-z0-9-]{1,39}/[A-Za-z0-9_.-]{1,100}", repo)
            or repo.split("/")[1] in (".", "..") or not SHA.fullmatch(head)
            or not re.fullmatch(r"[1-9][0-9]{0,9}", number)):
        return []
    pull = json.loads(fetch(repo, f"pulls/{number}"))
    if (pull["state"] != "open" or pull["number"] != int(number)
            or pull["user"]["login"] != "dependabot[bot]" or pull["head"]["sha"] != head
            or not pull["head"]["ref"].startswith("dependabot/")
            or any(pull[key]["repo"]["full_name"] != repo for key in ("head", "base"))):
        return []
    runs = json.loads(fetch(repo, f"actions/runs?head_sha={head}&per_page=30"))["workflow_runs"]
    seen, jobs = set(), []
    for run in runs:
        event = run["event"]
        if (event not in ("push", "pull_request") or run["head_branch"] != pull["head"]["ref"]
                or run["head_sha"] != head or run["repository"]["full_name"] != repo
                or run["head_repository"]["full_name"] != repo):
            continue
        # GitHub can update the embedded PR on old runs. Also check immutable run/job SHAs.
        if event == "pull_request" and not any(p["number"] == int(number) and p["head"]["sha"] == head
                                               for p in run["pull_requests"]):
            continue
        key = (event, run["workflow_id"])
        if key in seen:
            continue
        seen.add(key)
        if not green(run, head) or not identifier(run.get("run_attempt")):
            continue
        run_id, attempt = run["id"], run["run_attempt"]
        path = f"actions/runs/{run_id}/attempts/{attempt}/jobs?per_page=40"
        for job in json.loads(fetch(repo, path))["jobs"]:
            if not green(job, head) or job["run_id"] != run_id or job["run_attempt"] != attempt:
                continue
            kind = job_kind(job["name"])
            steps = successful_steps(job)
            if kind or steps:
                jobs.append((kind or "other", event, run_id, job["id"], steps))
        if len(seen) >= 4:
            break
    results = []
    # A push to main can replace the test merge while leaving the PR head intact.
    # Report that earlier result separately, only with the same PR as second parent.
    def prior_merge(sha, checkout_lines):
        if not any(line.endswith(f" {sha} -> pull/{number}/merge") for line in checkout_lines):
            return False
        commit = json.loads(fetch(repo, f"git/commits/{sha}"))
        parents = commit.get("parents", [])
        return commit.get("sha") == sha and len(parents) == 2 and parents[1].get("sha") == head

    # Keep the first smoke/e2e job for the log summary. Prefer jobs with
    # structured step evidence over additional shards of the same test suite.
    jobs.sort(key=lambda j: KINDS.index(j[0]))
    jobs[1:] = sorted(jobs[1:], key=lambda j: not j[4])
    for kind, event, run_id, job_id, steps in jobs[:6]:
        entry = {"event": event, "kind": kind,
                 "url": f"https://github.com/{repo}/actions/runs/{run_id}/job/{job_id}"}
        if steps:
            entry["steps"] = steps
        if not results and kind in ("smoke", "e2e"):
            try:
                raw = fetch(repo, f"actions/jobs/{job_id}/logs")
                summary = (log_summary(raw, head, pull.get("merge_commit_sha"), prior_merge)
                           if event == "pull_request" else log_summary(raw, head, None))
                if summary:
                    entry["log"] = summary
            except (OSError, ValueError, subprocess.SubprocessError):
                pass
        results.append(entry)
    return results


def main():
    head = os.getenv("HEAD_SHA", "")
    try:
        jobs = evidence(os.environ["REPO"], os.environ["PR_NUMBER"], head)
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        jobs = []
    print(json.dumps({"head_sha": head if SHA.fullmatch(head) else None, "jobs": jobs}))


if __name__ == "__main__":
    main()
