# frozen_string_literal: true

require "minitest/autorun"
require "open3"
require "tmpdir"
require "yaml"
require_relative "check_codeql"

class ControlsTest < Minitest::Test
  ROOT = File.expand_path("..", __dir__)
  WORKFLOWS = File.join(ROOT, ".github/workflows")
  RELEASE = YAML.safe_load(File.read(File.join(WORKFLOWS, "release.yaml"))).fetch("jobs")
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
    push = SHARED.dig("safe-outputs", "push-to-pull-request-branch")
    assert_equal "blocked", push.dig("protected-files", "policy")
    assert_equal 1, push.fetch("max")
    assert_equal false, push.fetch("fallback-as-pull-request")
    assert_includes SHARED.dig("jobs", "safe_outputs", "if"), "github.run_attempt == '1'"
    assert_equal ["head_guard"], SHARED.dig("safe-outputs", "needs")
    assert_equal "disabled", SHARED.dig("import-schema", "allow-nais", "default")
  end

  def test_codeql_blocks_required_check_and_release
    workflow = YAML.safe_load(File.read(File.join(WORKFLOWS, "test.yaml")))
    triggers = workflow["on"] || workflow.fetch(true)
    %w[pull_request merge_group workflow_call].each { |event| assert triggers.key?(event) }
    assert_includes triggers.dig("push", "branches"), "main"
    scan = workflow.fetch("jobs").fetch("codeql")
    assert_equal CodeQLReport::LANGUAGES, scan.dig("strategy", "matrix", "language")
    assert_equal({ "contents" => "read" }, scan.fetch("permissions"))
    refute scan.key?("continue-on-error")
    steps = scan.fetch("steps")
    init = steps.find { |step| step["uses"].to_s.include?("codeql-action/init@") }
    analyze = steps.find { |step| step["uses"].to_s.include?("codeql-action/analyze@") }
    assert_equal init["uses"].split("@").last, analyze["uses"].split("@").last
    assert_equal "security-extended", init.dig("with", "queries")
    assert_equal "linked", init.dig("with", "tools")
    assert_equal "never", analyze.dig("with", "upload")
    assert_equal false, analyze.dig("with", "upload-database")
    assert_includes steps.last.fetch("run"), "tests/check_codeql.rb"
    gate = workflow.fetch("jobs").fetch("test")
    assert_equal "Produktkontroll", gate["name"]
    assert_equal "codeql", gate["needs"]
    assert_equal "always()", gate["if"]
    assert_equal "needs.codeql.result != 'success'", gate["steps"].first["if"]
    assert_includes gate["steps"].first["run"], "exit 1"
  end

  def test_codeql_requires_a_complete_report_for_the_expected_language
    Dir.mktmpdir do |dir|
      path = File.join(dir, "javascript.sarif")
      run = { "tool" => { "driver" => { "name" => "CodeQL" }, "extensions" => [{ "name" => "codeql/javascript-queries" }] },
              "invocations" => [{ "executionSuccessful" => true }], "results" => [] }
      verify = -> { CodeQLReport.check(dir, "javascript") }
      assert_raises(RuntimeError) { verify.call }
      File.write(path, JSON.generate("runs" => [run]))
      verify.call
      [[], [run.merge("invocations" => [])], [run.merge("invocations" => [{ "executionSuccessful" => false }])],
       [run.merge("tool" => run["tool"].merge("extensions" => []))], [run.merge("results" => nil)],
       [run, run.merge("results" => [{ "ruleId" => "js/example", "message" => "PRIVATE" }])]].each do |runs|
        File.write(path, JSON.generate("runs" => runs))
        error = assert_raises(RuntimeError) { verify.call }
        refute_includes error.message, "PRIVATE"
      end
      File.write(path, "{")
      assert_raises(RuntimeError) { verify.call }
    end
  end

  def test_validation_uses_tools_from_the_pinned_workflow_and_only_checks_out_the_dispatch_commit
    jobs = YAML.safe_load(File.read(File.join(WORKFLOWS, "dependency-validation.yaml"))).fetch("jobs")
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
    assert_equal "$/.github/workflows/test.yaml", verify.fetch("uses")
    assert_includes verify.fetch("if"), "github.ref_protected"
    assert_equal({ "contents" => "read" }, verify.fetch("permissions"))
    release = RELEASE.fetch("release")
    assert_equal "verify", release.fetch("needs")
    assert_equal "release", release.dig("environment", "name")
    assert_equal({ "contents" => "write" }, release.fetch("permissions"))
    assert_equal [nil], release.fetch("steps").map { |step| step["uses"] }
  end

  # Exercise the real release script against an in-memory CLI substitute.
  GH = <<~'SH'
    gh() {
      case "$1 $2" in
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
    Open3.capture2e(env.merge(extra), "bash", "-c", GH + RELEASE["release"]["steps"].first["run"], unsetenv_others: true)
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
