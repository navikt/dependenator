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
  RELEASE_WORKFLOW = YAML.safe_load(File.read(File.join(WORKFLOWS, "release.yaml")))
  RELEASE = RELEASE_WORKFLOW.fetch("jobs")
  SHARED = YAML.safe_load(File.read(File.join(WORKFLOWS, "shared/dependenator.md")).split(/^---\s*$/, 3)[1])
  TARGET = "a" * 40

  def test_actions_are_pinned_and_checkouts_are_ephemeral
    sources = Dir[File.join(WORKFLOWS, "*.{yml,yaml}"), File.join(ROOT, "actions/**/action.{yml,yaml}")]
    documents = sources.map { |path| YAML.safe_load(File.read(path)) } + [SHARED]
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
    assert_equal ["documentation.red-gate.com"], SHARED.dig("safe-outputs", "allowed-domains")
    refute_includes SHARED.dig("network", "allowed"), "documentation.red-gate.com"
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

  def test_only_green_main_can_publish
    caller = TEST.dig("jobs", "release")
    assert_equal "$/.github/workflows/release.yaml", caller.fetch("uses")
    assert_equal %w[codeql test compile], caller.fetch("needs")
    caller.fetch("needs").each { |job| assert_includes caller.fetch("if"), "needs.#{job}.result == 'success'" }
    triggers = RELEASE_WORKFLOW["on"] || RELEASE_WORKFLOW.fetch(true)
    assert_equal ["workflow_call"], triggers.keys
    assert_equal({}, RELEASE_WORKFLOW.fetch("permissions"))
    assert_equal false, RELEASE_WORKFLOW.dig("concurrency", "cancel-in-progress")
    verify = RELEASE.fetch("verify")
    [caller, verify].each do |job|
      assert_includes job.fetch("if"), "github.repository == 'navikt/dependenator'"
      assert_includes job.fetch("if"), "github.event_name == 'push'"
      assert_includes job.fetch("if"), "github.ref == 'refs/heads/main'"
      assert_includes job.fetch("if"), "github.ref_protected"
    end
    assert_equal({ "actions" => "read", "security-events" => "read" }, verify.fetch("permissions"))
    release = RELEASE.fetch("release")
    assert_equal "verify", release.fetch("needs")
    assert_equal "release", release.dig("environment", "name")
    assert_equal({ "contents" => "write" }, release.fetch("permissions"))
    assert_equal verify["permissions"].merge(release["permissions"]), caller.fetch("permissions")
    RELEASE.each_value do |job|
      assert_equal 1, job.fetch("steps").size
      assert job["steps"].first.key?("run")
    end
  end

  def verify_main
    success = { "head_sha" => TARGET, "status" => "completed", "conclusion" => "success" }
    push = { "path" => ".github/workflows/test.yaml", "head_branch" => "main", "id" => 42,
             "event" => "push", "head_repository" => { "full_name" => "navikt/dependenator" },
             "head_sha" => TARGET, "status" => "in_progress" }
    names = LANGUAGES.map { |language| "CodeQL (#{language})" } + ["Produktkontroll", "Kompiler profiler"]
    jobs = names.map { |name| success.merge("run_id" => 42, "name" => name) }
    reports = %w[actions javascript-typescript python ruby].map.with_index do |lang, id|
      { "id" => id + 1, "ref" => "refs/heads/main", "commit_sha" => TARGET, "category" => "/language:#{lang}",
        "error" => "", "results_count" => 0 }
    end
    yield push, jobs, reports if block_given?
    env = { "TARGET_SHA" => TARGET, "GH_REPO" => "navikt/dependenator",
            "GITHUB_RUN_ID" => "42", "PUSH" => JSON.generate(push), "REPORTS" => JSON.generate(reports),
            "JOBS" => JSON.generate("total_count" => jobs.size, "jobs" => jobs) }
    Open3.capture2e(env, "bash", "-c", GH + RELEASE["verify"]["steps"].first["run"], unsetenv_others: true)
  end

  def test_release_accepts_a_green_push
    log, status = verify_main
    assert status.success?, log
  end

  def test_release_rejects_missing_incomplete_or_stale_results
    [
      ->(run, _, _) { run["id"] = 41 },
      ->(run, _, _) { run["head_sha"] = "b" * 40 },
      ->(run, _, _) { run["event"] = "pull_request" },
      ->(run, _, _) { run["head_branch"] = "feature" },
      ->(run, _, _) { run["path"] = ".github/workflows/other.yaml" },
      ->(run, _, _) { run["status"] = "completed" },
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
        "api "*/actions/runs/42) echo "$PUSH" ;;
        "api "*/actions/runs/42/jobs*) echo "$JOBS" ;;
        "api "*/code-scanning/analyses*) echo "$REPORTS" ;;
        "api "*/git/ref/heads/main) echo "${MAIN:-$TARGET_SHA}" ;;
        "api "*/releases\?per_page=100)
          [[ "$3 $4" == "--paginate --slurp" ]] || return 2
          [[ "$RELEASES" != unavailable ]] || return 1
          echo "$RELEASES" ;;
        "api "*/git/matching-refs/tags/*) echo "${TAGS:-[]}" ;;
        "release create")
          [[ "$4" == "--target" && "$5" == "$TARGET_SHA" && "$6" == "--title" && "$7" == "$3" &&
             "$8" == "--generate-notes" ]] || return 1
          echo "publish $3"
          CREATED=$3 ;;
        "api "*/releases/tags/*) echo "${IMMUTABLE:-true}" ;;
        "api "*/commits/refs%2Ftags%2F*)
          if [[ -n "${CREATED:-}" && "$2" == *"%2F$CREATED" ]]; then
            echo "${PUBLISHED:-$TARGET_SHA}"
          else
            echo "$PREVIOUS"
          fi ;;
        *) exit 99 ;;
      esac
    }
  SH

  def stable(tag)
    { "tag_name" => tag, "draft" => false, "prerelease" => false, "immutable" => true }
  end

  def publish(extra = {})
    step = RELEASE["release"]["steps"].first
    env = { "GITHUB_REF" => "refs/heads/main", "SERIES" => step.dig("env", "SERIES"), "GH_REPO" => "navikt/dependenator",
            "TARGET_SHA" => TARGET, "GITHUB_STEP_SUMMARY" => File::NULL, "RELEASES" => "[[]]", "PREVIOUS" => "b" * 40 }
    Open3.capture2e(env.merge(extra), "bash", "-c", GH + step["run"], unsetenv_others: true)
  end

  def test_automatic_release_uses_highest_stable_version_across_pages
    series = RELEASE.dig("release", "steps", 0, "env", "SERIES")
    pages = [[stable("#{series}.9"), stable("#{series}.15").merge("draft" => true)],
             [stable("#{series}.10"), stable("#{series}.12").merge("prerelease" => true)]]
    [[{}, "#{series}.0"], [{ "RELEASES" => JSON.generate(pages) }, "#{series}.11"],
     [{ "SERIES" => "v1.0", "RELEASES" => JSON.generate([[stable("v0.9.9")]]) }, "v1.0.0"]].each do |extra, version|
      output, status = publish(extra)
      assert status.success?, output
      assert_equal "publish #{version}\n", output
    end
  end

  def test_repeated_or_superseded_run_does_not_publish
    [{ "MAIN" => "b" * 40 },
     { "PREVIOUS" => TARGET, "RELEASES" => JSON.generate([[stable("v0.1.0")]]) }].each do |change|
      output, status = publish(change)
      assert status.success?, output
      assert_empty output
    end
  end

  def test_rejects_wrong_target_version_and_tag_before_publish
    series = RELEASE.dig("release", "steps", 0, "env", "SERIES")
    [{ "GITHUB_REF" => "refs/heads/test" }, { "SERIES" => "v1.01" }, { "GH_REPO" => "another/owner" },
     { "TAGS" => JSON.generate([{ "ref" => "refs/tags/#{series}.0" }]) },
     { "RELEASES" => "unavailable" }, { "RELEASES" => "[]" }, { "RELEASES" => "[[{}]]" },
     { "SERIES" => "v0.1", "RELEASES" => JSON.generate([[stable("v0.2.0")]]) },
     { "RELEASES" => JSON.generate([[stable("v0.1.0").merge("immutable" => false)]]) },
     { "RELEASES" => JSON.generate([[stable("invalid")]]) }].each do |change|
      output, status = publish(change)
      refute status.success?, change.inspect
      refute_includes output, "publish"
    end
  end

  def test_release_checks_immutable_tag_and_target
    refute publish("IMMUTABLE" => "false").last.success?
    refute publish("PUBLISHED" => "b" * 40).last.success?
  end
end
