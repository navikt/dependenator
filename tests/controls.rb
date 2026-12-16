# frozen_string_literal: true

require "minitest/autorun"
require "open3"
require "tmpdir"
require "yaml"
require "json"

class ControlsTest < Minitest::Test
  ROOT = File.expand_path("..", __dir__)
  WORKFLOWS = File.join(ROOT, ".github/workflows")
  TEST = YAML.safe_load(File.read(File.join(WORKFLOWS, "test.yaml")))
  LANGUAGES = %w[actions javascript python ruby].freeze
  RELEASE = YAML.safe_load(File.read(File.join(WORKFLOWS, "release.yaml")), aliases: true).fetch("jobs")
  SHARED = YAML.safe_load(File.read(File.join(WORKFLOWS, "shared/dependenator.md")).split(/^---\s*$/, 3)[1])
  TARGET = "a" * 40

  def test_actions_are_pinned_and_checkouts_are_ephemeral
    sources = Dir[File.join(WORKFLOWS, "*.{yml,yaml}"), File.join(ROOT, "actions/**/action.{yml,yaml}")]
    documents = sources.map { |path| YAML.safe_load(File.read(path), aliases: true) } + [SHARED]
    walk = lambda do |node|
      if node.is_a?(Hash)
        if node.key?("uses")
          ref = node.fetch("uses")
          if ref.start_with?("$/")
            path = File.expand_path(ref.delete_prefix("$/"), ROOT)
            assert path.start_with?(ROOT + "/") && (File.file?(path) || File.file?(File.join(path, "action.yaml"))), ref
          else
            assert_match(%r{\A[\w.-]+/[\w./-]+@[a-f0-9]{40}\z}, ref)
          end
          assert_equal false, node.dig("with", "persist-credentials") if ref.start_with?("actions/checkout@")
        end
        node.each_value { |value| walk.call(value) }
      elsif node.is_a?(Array)
        node.each { |value| walk.call(value) }
      end
    end
    walk.call(documents)
    SHARED.fetch("plugins").each { |plugin| assert_match(%r{\Anavikt/grillmester/plugin@[0-9a-f]{40}\z}, plugin) }
  end

  def test_privileged_outputs_are_gated
    assert_equal "approved", SHARED.dig("tools", "github", "min-integrity")
    assert_equal false, SHARED.dig("safe-outputs", "threat-detection", "continue-on-error")
    push = SHARED.dig("safe-outputs", "push-to-pull-request-branch")
    assert_equal "blocked", push.dig("protected-files", "policy")
    assert_equal 1, push.fetch("max")
    assert_equal false, push.fetch("fallback-as-pull-request")
    assert_includes SHARED.dig("jobs", "safe_outputs", "if"), "github.run_attempt == '1'"
    assert_equal ["head_guard"], SHARED.dig("safe-outputs", "needs")
    assert_equal "disabled", SHARED.dig("import-schema", "allow-nais", "default")
  end

  def test_codeql_uploads_once_and_blocks_the_required_check
    triggers = TEST["on"] || TEST.fetch(true)
    assert_equal %w[merge_group pull_request push], triggers.keys.sort
    assert_equal ["main"], triggers.dig("push", "branches")
    jobs = TEST.fetch("jobs")
    scan = jobs.fetch("codeql")
    assert_equal LANGUAGES, scan.dig("strategy", "matrix", "language")
    assert_equal({ "contents" => "read", "security-events" => "write" }, scan.fetch("permissions"))
    refute scan.key?("continue-on-error")
    steps = scan.fetch("steps")
    init, analyze = steps.select { |s| s["uses"].to_s.start_with?("github/codeql-action/") }
    assert_equal init["uses"].sub("/init@", "/analyze@"), analyze["uses"]
    assert_equal "security-extended", init.dig("with", "queries")
    assert_equal "linked", init.dig("with", "tools")
    assert_equal "none", init.dig("with", "build-mode")
    assert_equal "${{ github.event_name == 'merge_group' && 'never' || 'always' }}", analyze.dig("with", "upload")
    assert_equal "/language:${{ matrix.language == 'javascript' && 'javascript-typescript' || matrix.language }}",
                 analyze.dig("with", "category")
    assert_equal true, analyze.dig("with", "wait-for-processing")
    assert_equal false, analyze.dig("with", "upload-database")
    assert_equal 4, steps.size
    gate = jobs.fetch("test")
    assert_equal "Produktkontroll", gate["name"]
    assert_equal "codeql", gate["needs"]
    assert_equal "always()", gate["if"]
    assert_equal "needs.codeql.result != 'success'", gate["steps"].first["if"]
    assert_includes gate["steps"].first["run"], "exit 1"
    %w[test compile].each { |job| assert_equal({ "contents" => "read" }, jobs.dig(job, "permissions")) }
  end

  def test_codeql_requires_a_complete_report_for_the_expected_language
    Dir.mktmpdir do |dir|
      Dir.mkdir(File.join(dir, "codeql-results"))
      path = File.join(dir, "codeql-results", "javascript.sarif")
      run = { "tool" => { "driver" => { "name" => "CodeQL" }, "extensions" => [{ "name" => "codeql/javascript-queries" }] },
              "invocations" => [{ "executionSuccessful" => true }], "results" => [] }
      verify = lambda do
        env = { "RUNNER_TEMP" => dir, "LANGUAGE" => "javascript" }
        Open3.capture2e(env, "bash", "-c", TEST.dig("jobs", "codeql", "steps").last.fetch("run"), chdir: dir)
      end
      refute verify.call.last.success?
      valid = JSON.generate("runs" => [run])
      File.write(path, valid)
      log, status = verify.call
      assert status.success?, log
      [[], [run.merge("invocations" => [])], [run.merge("invocations" => [{ "executionSuccessful" => false }])],
       [run.merge("tool" => run["tool"].merge("extensions" => []))], [run.merge("results" => nil)],
       [run, run.merge("results" => [{ "ruleId" => "js/example", "message" => "PRIVATE" }])]].each do |runs|
        File.write(path, JSON.generate("runs" => runs))
        output, status = verify.call
        refute status.success?
        refute_includes output, "PRIVATE"
        assert_includes output, "js/example" if runs.length == 2
      end
      ["{", "", valid + valid].each do |bad|
        File.write(path, bad)
        refute verify.call.last.success?
      end
      File.rename(path, path + ".real")
      File.symlink(path + ".real", path)
      refute verify.call.last.success?
    end
  end

  def test_validation_uses_tools_from_the_pinned_workflow_and_only_checks_out_the_dispatch_commit
    jobs = YAML.safe_load(File.read(File.join(WORKFLOWS, "dependency-validation.yaml"))).fetch("jobs")
    scan = jobs.fetch("scan")
    assert_equal({ "contents" => "read" }, scan.fetch("permissions"))
    init, analyze = scan["steps"].select { |step| step["uses"].to_s.start_with?("github/codeql-action/") }
    assert_equal init["uses"].sub("/init@", "/analyze@"), analyze["uses"]
    assert_equal "linked", init.dig("with", "tools")
    assert_equal "${{ matrix.language == 'java-kotlin' && 'manual' || 'none' }}", init.dig("with", "build-mode")
    assert_equal "never", analyze.dig("with", "upload")
    assert_equal false, analyze.dig("with", "upload-database")
    jobs.each do |name, job|
      steps = job.fetch("steps")
      assert_equal "$/actions/validation-tools", steps.first["uses"]
      checkouts = steps.select { |s| s["uses"].to_s.start_with?("actions/checkout@") }
      if %w[build scan].include?(name)
        assert_equal 1, checkouts.size
        assert_equal 0, checkouts.first.dig("with", "fetch-depth")
        refute checkouts.first.fetch("with").key?("ref")
        assert_includes steps[2].fetch("run"), "select-revision.sh"
      else
        assert_empty checkouts
      end
    end
    tools = File.join(ROOT, "actions/validation-tools")
    locate = YAML.safe_load(File.read(File.join(tools, "action.yaml"))).dig("runs", "steps", 0, "run")
    Dir.mktmpdir do |workspace|
      output = File.join(workspace, "outputs")
      env = { "GITHUB_OUTPUT" => output, "GITHUB_ACTION_PATH" => tools }
      log, status = Open3.capture2e(env, "bash", "-c", locate, chdir: workspace)
      assert status.success?, log
      assert_equal "scripts=#{File.realpath(File.join(ROOT, '.github/scripts/dependency-validation'))}", File.read(output).strip
    end
  end

  def test_release_has_separate_read_only_verification
    verify = RELEASE.fetch("verify")
    assert_includes verify.fetch("if"), "github.ref_protected"
    read = { "actions" => "read", "security-events" => "read" }
    assert_equal read, verify.fetch("permissions")
    release = RELEASE.fetch("release")
    assert_equal "verify", release.fetch("needs")
    assert_equal "release", release.dig("environment", "name")
    assert_equal read.merge("contents" => "write"), release.fetch("permissions")
    assert_equal [verify.fetch("steps").first], release.fetch("steps")[0...-1]
    assert release.fetch("steps").all? { |step| step.key?("run") }
  end

  def verify_main
    success = { "head_sha" => TARGET, "status" => "completed", "conclusion" => "success" }
    push = success.merge("path" => ".github/workflows/test.yaml", "head_branch" => "main", "id" => 42,
                         "event" => "push", "head_repository" => { "full_name" => "navikt/dependenator" })
    names = LANGUAGES.map { |language| "CodeQL (#{language})" } + ["Produktkontroll", "Kompiler profiler"]
    jobs = names.map { |name| success.merge("run_id" => 42, "name" => name) }
    reports = %w[actions javascript-typescript python ruby].map.with_index do |lang, id|
      { "id" => id + 1, "ref" => "refs/heads/main", "commit_sha" => TARGET, "category" => "/language:#{lang}",
        "error" => "", "results_count" => 0 }
    end
    runs = [push]
    yield runs, jobs, reports if block_given?
    env = { "TARGET_SHA" => TARGET, "GH_REPO" => "navikt/dependenator",
            "PUSH" => JSON.generate("workflow_runs" => runs), "REPORTS" => JSON.generate(reports),
            "JOBS" => JSON.generate("total_count" => jobs.size, "jobs" => jobs) }
    Open3.capture2e(env, "bash", "-c", GH + RELEASE["verify"]["steps"].first["run"], unsetenv_others: true)
  end

  def test_release_accepts_a_green_push
    log, status = verify_main
    assert status.success?, log
  end

  def test_release_rejects_missing_incomplete_or_stale_results
    [
      ->(runs, _, _) { runs.clear },
      ->(runs, _, _) { runs.first["head_sha"] = "b" * 40 },
      ->(runs, _, _) { runs.first["event"] = "pull_request" },
      ->(runs, _, _) { runs.unshift(runs.first.merge("conclusion" => "failure")) },
      ->(_, jobs, _) { jobs.pop },
      ->(_, jobs, _) { jobs.first["conclusion"] = "skipped" },
      ->(_, jobs, _) { jobs.last["run_id"] = 41 },
      ->(_, _, reports) { reports.first["commit_sha"] = "b" * 40 },
      ->(_, _, reports) { reports.last["error"] = "incomplete" },
      ->(_, _, reports) { reports << reports.first.merge("id" => 5, "results_count" => 1) }
    ].each do |change|
      log, status = verify_main(&change)
      refute status.success?, "Accepted #{change.source_location}: #{log}"
    end
  end

  # Exercise the real release script against an in-memory CLI substitute.
  GH = <<~'SH'
    gh() {
      case "$1 $2" in
        "api "*/actions/workflows/test.yaml/runs*"event=push&head_sha=$TARGET_SHA&"*) echo "$PUSH" ;;
        "api "*/actions/runs/42/jobs*) echo "$JOBS" ;;
        "api "*/code-scanning/analyses*) echo "$REPORTS" ;;
        "api "*/git/ref/heads/main) echo "${MAIN:-$TARGET_SHA}" ;;
        "api "*/git/matching-refs/tags/*) echo "${TAG_EXISTS:-0}" ;;
        "release view") return 1 ;;
        "release create") [[ "$3" == "$VERSION" && "$4" == "--target" && "$5" == "$TARGET_SHA" ]] || return 1
                          echo "publish" ;;
        "api "*/releases/tags/*) echo "${IMMUTABLE:-true}" ;;
        "api "*/commits/*) echo "${PUBLISHED:-$TARGET_SHA}" ;;
        *) exit 99 ;;
      esac
    }
  SH

  def publish(extra = {})
    env = { "REF" => "refs/heads/main", "VERSION" => "v1.2.3", "GH_REPO" => "navikt/dependenator",
            "TARGET_SHA" => TARGET, "GITHUB_STEP_SUMMARY" => File::NULL }
    Open3.capture2e(env.merge(extra), "bash", "-c", GH + RELEASE["release"]["steps"].last["run"], unsetenv_others: true)
  end

  def test_rejects_wrong_target_version_and_tag_before_publish
    [{ "REF" => "refs/heads/test" }, { "MAIN" => "b" * 40 }, { "VERSION" => "v1.01.0" },
     { "TAG_EXISTS" => "1" }, { "GH_REPO" => "another/owner" }].each do |change|
      output, status = publish(change)
      refute status.success?
      refute_includes output, "publish"
    end
  end

  def test_release_checks_immutable_tag_and_target
    output, status = publish
    assert status.success?, output
    assert_equal "publish\n", output
    refute publish("IMMUTABLE" => "false").last.success?
    refute publish("PUBLISHED" => "b" * 40).last.success?
  end
end
