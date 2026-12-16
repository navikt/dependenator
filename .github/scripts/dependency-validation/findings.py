"""Compare CodeQL findings from the base and the exact PR commit."""
import argparse
import collections
import hashlib
import json
import os
import re
from pathlib import Path


def read_findings(directory):
    findings = collections.Counter()
    scans = list(Path(directory).glob("*.sarif"))
    if not scans:
        raise ValueError("CodeQL produced no SARIF file")
    for scan in scans:
        report = json.loads(scan.read_bytes())
        runs = report.get("runs")
        if not runs:
            raise ValueError("Empty CodeQL report")
        for run in runs:
            if run["tool"]["driver"]["name"] != "CodeQL":
                raise ValueError("Unexpected SARIF producer")
            if any(not item.get("executionSuccessful", True) for item in run.get("invocations", [])):
                raise ValueError("CodeQL reported an incomplete analysis")
            if not isinstance(run["results"], list):
                raise ValueError("Invalid CodeQL results")
            for result in run["results"]:
                if result.get("kind", "fail") not in ("fail", "review", "open"):
                    continue
                # Keep paths and locations: identical rule names across
                # unrelated files must never cancel one another out.
                key = [result["ruleId"], result["message"], result["locations"],
                       result.get("partialFingerprints", {}), result.get("codeFlows", [])]
                digest = hashlib.sha256(json.dumps(key, sort_keys=True).encode()).hexdigest()
                findings[digest] += 1
    return findings


def load_findings(directory, revision, language):
    # Treat files from the scan runner as untrusted input. A digest confirms
    # transport integrity, not the origin or the meaning of the contents.
    path = directory / f"dependency-scan-{revision}-{language}.json"
    if path.is_symlink() or not path.is_file() or path.stat().st_size > 8 * 1024 * 1024:
        raise ValueError("Missing or invalid CodeQL artifact")
    report = json.loads(path.read_bytes())
    expected = os.environ["HEAD_SHA" if revision == "head" else "BASE_SHA"]
    if (not isinstance(report, dict) or set(report) != {"sha", "language", "findings"}
            or report["sha"] != expected or report["language"] != language):
        raise ValueError("CodeQL report does not match the expected commit or language")
    findings = report["findings"]
    if not isinstance(findings, dict) or any(
            not re.fullmatch(r"[a-f0-9]{64}", digest) or type(count) is not int or count <= 0
            for digest, count in findings.items()):
        raise ValueError("Invalid CodeQL counts")
    return collections.Counter(findings)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("operation", choices=["summarize", "compare"])
    parser.add_argument("directory", type=Path)
    parser.add_argument("languages", nargs="?", help="JSON list of the analysed languages")
    args = parser.parse_args()
    if args.operation == "summarize":
        print(json.dumps({"sha": os.environ["TARGET"], "language": os.environ["LANGUAGE"],
                          "findings": read_findings(args.directory)}))
        return
    try:
        languages = json.loads(args.languages or "")
    except json.JSONDecodeError:
        parser.error("languages must be a JSON list")
    if (not isinstance(languages, list) or "actions" not in languages
            or not set(languages) <= {"actions", "javascript-typescript", "java-kotlin"}):
        parser.error("unknown languages")
    count = 0
    for language in languages:
        base = load_findings(args.directory, "base", language)
        head = load_findings(args.directory, "head", language)
        new = sum((head - base).values())
        print(f"{language}: {new} nye funn")
        count += new
    if count:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
