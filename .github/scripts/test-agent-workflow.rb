# frozen_string_literal: true

require "fileutils"
require "json"
require "minitest/autorun"
require "open3"
require "tmpdir"
require "yaml"

class LockfileWorkflowTest < Minitest::Test
  WORKFLOW = File.expand_path("../workflows/shared/dependenator.md", __dir__)
  JOBS = YAML.safe_load(File.read(WORKFLOW).split(/^---\s*$/, 3).fetch(1)).fetch("jobs")
  GUARD_STEPS = JOBS.fetch("package_guard").fetch("steps").to_h { |step| [step["id"], step["run"]] }
  APPLY = GUARD_STEPS.fetch("apply")
  PUSH = JOBS.fetch("lockfile_push").fetch("steps").find { |step| step["id"] == "push" }.fetch("run")

  def setup
    @tmp = Dir.mktmpdir("lockfile-workflow")
    @repo = File.join(@tmp, "checkout")
    @remote = File.join(@tmp, "remote.git")
    @branch = "dependabot/npm_and_yarn/example-2"
    FileUtils.mkdir_p(@repo)
    @env = {
      "GIT_CONFIG_GLOBAL" => File.join(@tmp, "fixture.gitconfig"), "GIT_CONFIG_NOSYSTEM" => "1", "GIT_ALLOW_PROTOCOL" => "file",
      "RUNNER_TEMP" => @tmp, "GITHUB_OUTPUT" => File.join(@tmp, "outputs"),
      "GIT_TOKEN" => "fixture", "REPO" => "fixture/consumer", "HEAD_REF" => @branch,
      "LOCKFILE" => "package-lock.json",
    }
    git("init", "--quiet", "--bare", @remote)
    git("init", "--quiet")
    git("config", "user.name", "Fixture")
    git("config", "user.email", "fixture@example.invalid")
    git("config", "--global", "url.#{@remote}.insteadOf", "https://github.com/fixture/consumer.git")
    git("checkout", "-qb", "main")
    write("package.json", '{"dependencies":{"example":"0.9.0"}}')
    write("package-lock.json", '{"lockfileVersion":3}')
    git("add", ".")
    git("commit", "-qm", "Initial dependency")
    @default_sha = git("rev-parse", "HEAD")
    git("checkout", "-qb", @branch)
    write("package.json", '{"dependencies":{"example":"1.0.0"}}')
    git("commit", "-qam", "Dependabot update")
    @env["VALIDATED_SHA"] = git("rev-parse", "HEAD")
    write("package.json", '{"dependencies":{"example":"2.0.0"}}')
    git("commit", "-qam", "Update dependency")
    @env["PUSHED_SHA"] = git("rev-parse", "HEAD")
    @env["TREE"] = git("rev-parse", "HEAD^{tree}")
    git("push", "--quiet", @remote, "HEAD:refs/heads/#{@branch}")
    artifact = File.join(@tmp, "prepared-lockfile", @env.fetch("LOCKFILE"))
    FileUtils.mkdir_p(File.dirname(artifact))
    File.write(artifact, '{"lockfileVersion":3,"packages":{}}')
    @env["LOCK_BLOB"] = git("hash-object", "--no-filters", artifact)
  end

  def teardown
    FileUtils.remove_entry(@tmp)
  end

  def write(path, content)
    File.write(File.join(@repo, path), content)
  end

  def git(*args)
    out, status = Open3.capture2e(@env, "git", *args, chdir: @repo)
    assert status.success?, out
    out.strip
  end

  def run_step(script, env: @env, chdir: @repo)
    File.write(env.fetch("GITHUB_OUTPUT"), "")
    Open3.capture2e(env, "bash", "-c", script, chdir: chdir)
  end

  # Each job attempt starts on a fresh runner. Only its downloaded artifact
  # and the bare remote are available to the job with write permission.
  def run_push
    Dir.mktmpdir("push-runner", @tmp) do |runner|
      temp = File.join(runner, "temp")
      workspace = File.join(runner, "workspace")
      FileUtils.mkdir_p([temp, workspace])
      FileUtils.cp_r(File.join(@tmp, "prepared-lockfile"), temp)
      result = run_step(PUSH, env: @env.merge("RUNNER_TEMP" => temp, "GITHUB_WORKSPACE" => workspace), chdir: workspace)
      assert_empty Dir.glob(File.join(runner, "**", "package.json"), File::FNM_DOTMATCH), "push job checked out PR files"
      result
    end
  end

  def tip
    git("--git-dir=#{@remote}", "rev-parse", "refs/heads/#{@branch}")
  end

  def test_ci_logs_are_bounded_and_filtered
    workflow = YAML.safe_load(File.read(WORKFLOW).split(/^---\s*$/, 3).fetch(1))
    step = workflow.fetch("pre-agent-steps").find { |item| item["name"].include?("logger fra feilede") }
    dir = File.join(@tmp, "logs")
    script = step.fetch("run").sub("/tmp/gh-aw/agent/ci-logs", dir)
    @env.merge!("GH_TOKEN" => "fixture", "GITHUB_API_URL" => "https://example.invalid",
                "HEAD_SHA" => @env.fetch("VALIDATED_SHA"))
    out, status = run_step(<<~'SH' + script)
      gh() { printf '321\n'; }
      curl() {
        for n in {1..150}; do echo "FAIL test $n"; done
        echo 'Authorization: fixture error'
        echo 'unexpected value someone@example.invalid'
        echo 'Exception 00000000000'
        echo 'unrelated output'
        echo '2026-01-01T11:00:00.123Z Error TS2322: Expected string'
      }
    SH
    assert status.success?, out
    log = File.read(File.join(dir, "321.log"))
    assert_includes log, "Error TS2322: Expected string"
    assert_equal 100, log.lines.length
    refute_match(/fixture|@|00000000000|unrelated|2026-01-01/, log + out)
  end

  def test_preparation_precedes_every_push
    guard = JOBS.fetch("package_guard")
    assert_equal({ "contents" => "read", "packages" => "read" }, guard.fetch("permissions"))
    %w[paths check inputs prepare].each { |id| assert_includes guard.fetch("outputs").fetch("reason"), "steps.#{id}.outputs.reason" }
    assert_includes JOBS.fetch("head_guard").fetch("needs"), "package_guard"
    assert_includes JOBS.fetch("safe_outputs").fetch("if"), "needs.head_guard.result == 'success'"
    push = JOBS.fetch("lockfile_push")
    assert_equal({ "contents" => "write" }, push.fetch("permissions"))
    refute push.fetch("steps").any? { |step| step["uses"].to_s.start_with?("actions/checkout@") }, "push job checks out PR files"
  end

  def test_bundle_and_patch_must_agree_before_preparing_a_lockfile
    artifacts = File.join(@tmp, "dependenator-agent")
    FileUtils.mkdir_p(artifacts)
    git("bundle", "create", File.join(artifacts, "aw-fix.bundle"), @branch, "^#{@env.fetch("VALIDATED_SHA")}")
    patch = File.join(artifacts, "aw-fix.patch")
    File.write(patch, git("format-patch", "-1", "--stdout", @env.fetch("PUSHED_SHA")) + "\n")
    git("checkout", "--quiet", "--detach", @default_sha)

    out, status = run_step(APPLY)
    assert status.success?, out
    assert_equal "tree=#{@env.fetch("TREE")}", File.read(@env.fetch("GITHUB_OUTPUT")).strip
    assert_equal @default_sha, git("rev-parse", "HEAD")
    assert_empty git("status", "--porcelain")
    assert_equal git("show", "#{@env.fetch("VALIDATED_SHA")}:package.json"), File.read(File.join(@tmp, "dependenator-base.json"))
    assert_equal git("show", "#{@env.fetch("PUSHED_SHA")}:package.json"), File.read(File.join(@tmp, "dependenator-next.json"))

    git("checkout", "--quiet", "--detach", @env.fetch("VALIDATED_SHA"))
    write("package.json", '{"dependencies":{"example":"3.0.0"}}')
    git("commit", "-qam", "Alternative dependency update")
    File.write(patch, git("format-patch", "-1", "--stdout", "HEAD") + "\n")
    git("checkout", "--quiet", "--detach", @default_sha)
    _, status = run_step(APPLY)
    refute status.success?
    refute_match(/^tree=/, File.read(@env.fetch("GITHUB_OUTPUT")))
  end

  def test_patch_only_series_applies_each_change_to_the_validated_tree
    write("README.md", "Usage updated for the new dependency.\n")
    git("add", "README.md")
    git("commit", "-qm", "Update usage")
    expected = git("rev-parse", "HEAD^{tree}")
    artifacts = File.join(@tmp, "dependenator-agent")
    FileUtils.mkdir_p(artifacts)
    patch = git("format-patch", "--stdout", "#{@env.fetch("VALIDATED_SHA")}..HEAD")
    File.write(File.join(artifacts, "aw-fix.patch"), patch + "\n")
    git("checkout", "--quiet", "--detach", @default_sha)

    out, status = run_step(APPLY)
    assert status.success?, out
    assert_equal "tree=#{expected}", File.read(@env.fetch("GITHUB_OUTPUT")).strip
    assert_equal "README.md\0package.json\0", File.read(File.join(@tmp, "dependenator-agent-paths"))
    refute File.exist?(File.join(@repo, "README.md"))
    assert_equal @default_sha, git("rev-parse", "HEAD")
    assert_empty git("status", "--porcelain")
  end

  def override_patch(extra_commit: false)
    File.symlink(File.expand_path("../../actions/automerge/selector", __dir__), File.join(@tmp, "dependenator-tools"))
    artifacts = File.join(@tmp, "dependenator-agent")
    FileUtils.mkdir_p(artifacts)
    git("checkout", "--quiet", "--detach", @default_sha)
    git("rm", "-q", "package-lock.json")
    write("pnpm-lock.yaml", "lockfileVersion: '9.0'\n")
    write("pnpm-workspace.yaml", "overrides:\n  example: 0.9.0\n")
    git("add", ".")
    git("commit", "-qm", "Use pnpm")
    @default_sha = git("rev-parse", "HEAD")
    write("package.json", '{"dependencies":{"example":"1.0.0"}}')
    git("commit", "-qam", "Dependabot update")
    @env["VALIDATED_SHA"] = git("rev-parse", "HEAD")
    if extra_commit
      write("pnpm-workspace.yaml", "overrides:\n  example: 8.0.0\n")
      git("commit", "-qam", "Intermediate change")
    end
    write("pnpm-workspace.yaml", "overrides:\n  example: 1.0.0\n")
    git("commit", "-qam", "Update existing override")
    patch = git("format-patch", "--stdout", "#{@env.fetch("VALIDATED_SHA")}..HEAD")
    File.write(File.join(artifacts, "aw-fix.patch"), patch + "\n")
    git("checkout", "--quiet", "--detach", @default_sha)
  end

  def test_isolated_override_requires_the_signed_update_and_keeps_the_trusted_checkout
    override_patch
    outputs = guard_step("apply")
    @env.merge!("OVERRIDE" => outputs.fetch("override"), "TREE" => outputs.fetch("tree"), "GH_REPO" => "fixture/consumer")
    assert_equal "true", @env["OVERRIDE"]
    assert_empty guard_step("paths")
    steps = JOBS.fetch("package_guard").fetch("steps")
    signature = steps.find { |s| s["id"] == "signature" }
    assert_equal "steps.apply.outputs.override == 'true'", signature.fetch("if")
    assert_operator steps.index(signature), :<, steps.index { |s| s["id"] == "check" }
    data = {sha: @env["VALIDATED_SHA"], author: {login: "dependabot[bot]", id: 49699333},
            committer: {login: "web-flow"}, commit: {verification: {verified: true}}, parents: [{sha: @default_sha}]}
    gh = "gh() { cat \"$RUNNER_TEMP/commit.json\"; }\n"
    [{}, {sha: "0" * 40}, {author: {login: "dependabot[bot]", id: 1}}, {committer: {login: "other"}},
     {commit: {verification: {verified: false}}}, {parents: [{}, {}]}].each do |change|
      File.write(File.join(@tmp, "commit.json"), JSON.generate(data.merge(change)))
      out, status = run_step(gh + signature.fetch("run"))
      assert_equal change.empty?, status.success?, out
    end
    assert_equal "pnpm", guard_step("check").fetch("tool")
    @env["LOCKFILE"] = "pnpm-lock.yaml"
    assert_equal git("rev-parse", "HEAD:pnpm-lock.yaml"), guard_step("inputs").fetch("validated_blob")
    assert_equal "overrides:\n  example: 1.0.0\n", File.read(File.join(@tmp, "dependenator-next-workspace.yaml"))
    assert_equal "overrides:\n  example: 0.9.0\n", File.read(File.join(@repo, "pnpm-workspace.yaml"))
    assert_empty git("status", "--porcelain")
  end

  def test_override_cannot_hide_an_intermediate_configuration_change
    override_patch(extra_commit: true)
    assert_match(/isolert commit/, guard_step("apply", success: false).fetch("reason"))
  end

  def test_push_without_verifiable_changes_is_rejected
    FileUtils.mkdir_p(File.join(@tmp, "dependenator-agent"))
    assert_match(/mangler endringer/, guard_step("apply", success: false).fetch("reason"))
  end

  def test_rejects_non_regular_files_before_path_checks
    artifacts = File.join(@tmp, "dependenator-agent")
    FileUtils.mkdir_p(artifacts)
    File.symlink("package.json", File.join(@repo, "alias.ts"))
    git("add", "alias.ts")
    git("commit", "-qm", "Link")
    git("bundle", "create", File.join(artifacts, "aw-fix.bundle"), @branch, "^#{@env.fetch("VALIDATED_SHA")}")
    git("checkout", "--quiet", "--detach", @default_sha)
    assert_match(/filtype/, guard_step("apply", success: false).fetch("reason"))
  end

  def test_head_guard_revalidates_target_and_identity
    guard = JOBS.fetch("head_guard").fetch("steps").first.fetch("run")
    @env.merge!("NUMBER" => "44", "EXPECTED" => @env.fetch("VALIDATED_SHA"), "BRANCH" => @branch,
                "BASE" => "main", "GITHUB_REF" => "refs/heads/main")
    pr = {state: "open", user: {login: "dependabot[bot]"}, base: {ref: "main", repo: {id: 1}},
          head: {ref: @branch, repo: {id: 1}, sha: @env.fetch("EXPECTED")}}
    script = "gh() { cat fixture.json; }\n" + guard
    write("fixture.json", JSON.generate(pr))
    out, status = run_step(script)
    assert status.success?, out
    [{state: "closed"}, {user: {login: "someone"}}, {base: {ref: "other", repo: {id: 1}}},
     {head: pr[:head].merge(repo: {id: 2})}, {head: pr[:head].merge(sha: "f" * 40)}].each do |change|
      write("fixture.json", JSON.generate(pr.merge(change)))
      refute run_step(script).last.success?
    end
  end

  # The fixture has no external dependencies. npm creates the baseline with
  # the same offline resolver that will later check its byte-for-byte result.
  def prepare_guard_fixture(workspace: false)
    tools_root = File.expand_path("../..", __dir__)
    File.symlink(File.join(tools_root, "actions/automerge/selector"), File.join(@tmp, "dependenator-tools"))
    @env.merge!("GITHUB_WORKSPACE" => @tmp, "npm_config_offline" => "true",
                "npm_config_cache" => File.join(@tmp, "npm-cache"), "npm_config_userconfig" => "/dev/null")
    git("checkout", "--quiet", "--detach", @default_sha)
    manifest = { "name" => "fixture", "version" => "1.0.0", "private" => true }
    if workspace
      manifest["workspaces"] = ["packages/*"]
      FileUtils.mkdir_p(File.join(@repo, "packages/app"))
      write("packages/app/package.json", JSON.generate({ "name" => "app", "version" => "1.0.0" }) + "\n")
    end
    write("package.json", JSON.generate(manifest) + "\n")
    out, status = Open3.capture2e(@env, "npm", "install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund", chdir: @repo)
    assert status.success?, out
    git("add", ".")
    git("commit", "-qm", "Offline npm baseline")
    @default_sha = git("rev-parse", "HEAD")
    yield if block_given?
    git("add", ".")
    git("commit", "--allow-empty", "-qm", "Dependency update")
    @env["VALIDATED_SHA"] = git("rev-parse", "HEAD")
    FileUtils.cp(File.join(@repo, "package.json"), File.join(@tmp, "dependenator-base.json"))
    File.write(File.join(@tmp, "dependenator-next.json"), JSON.pretty_generate(manifest) + "\n")
    git("checkout", "--quiet", "--detach", @default_sha)
  end

  def guard_step(id, success: true)
    out, status = run_step(GUARD_STEPS.fetch(id))
    assert_equal success, status.success?, out
    File.readlines(@env.fetch("GITHUB_OUTPUT"), chomp: true).map { |line| line.split("=", 2) }.to_h
  end

  def test_guard_rejects_agent_files_that_validation_would_reject
    File.symlink(File.expand_path("../../actions/automerge/selector", __dir__), File.join(@tmp, "dependenator-tools"))
    File.write(File.join(@tmp, "dependenator-agent-paths"), "src/app.ts\0nais/envs/.env.dev\0")
    assert_match(/Nais-manifester/, guard_step("paths", success: false).fetch("reason"))
    @env["ALLOW_NAIS"] = "enabled"
    assert_empty guard_step("paths")
    File.write(File.join(@tmp, "dependenator-agent-paths"), "src/app.ts\0.pnpmfile.cjs\0")
    assert_match(/\.pnpmfile\.cjs/, guard_step("paths", success: false).fetch("reason"))
  end

  def test_guard_uses_baseline_node_and_pnpm_versions_before_resolution
    guard = JOBS.fetch("package_guard")
    toolchain = guard.fetch("steps").find { |step| step["id"] == "toolchain" }
    assert_includes toolchain.fetch("run"), "node-version.js"
    assert_includes toolchain.fetch("run"), "dependenator-baseline"
    assert_includes toolchain.fetch("run"), "devEngines.packageManager"
    assert_includes guard.fetch("outputs").fetch("reason"), "steps.toolchain.outputs.reason"
    pnpm_setup = guard.fetch("steps").find { |step| step.fetch("uses", "").start_with?("pnpm/action-setup@") }
    assert_equal false, pnpm_setup.fetch("with").fetch("run_install")
    assert_equal "pr/package.json", pnpm_setup.fetch("with").fetch("package_json_file")
    node_setup = guard.fetch("steps").find { |step| step.fetch("uses", "").include?("actions/setup-node@") }
    assert_equal "${{ steps.toolchain.outputs.version }}", node_setup.fetch("with").fetch("node-version")
  end

  def test_guard_rejects_an_existing_pr_configuration_change_before_resolution
    prepare_guard_fixture { write(".npmrc", "fund=false\n") }
    assert_equal "npm", guard_step("check").fetch("tool")
    outputs = guard_step("inputs", success: false)
    assert_match(/konfigurasjon/, outputs.fetch("reason"))
    refute outputs.key?("validated_blob")
  end

  def test_guard_checks_the_validated_manifest_against_the_trusted_ancestor
    prepare_guard_fixture do
      manifest = JSON.parse(File.read(File.join(@repo, "package.json")))
      write("package.json", JSON.generate(manifest.merge("name" => "renamed-fixture")))
    end
    assert_includes guard_step("check", success: false).fetch("reason"), "name"
  end

  def test_guard_rejects_an_unreproducible_lockfile_before_applying_the_edit
    prepare_guard_fixture do
      lock = JSON.parse(File.read(File.join(@repo, "package-lock.json")))
      lock.fetch("packages")["node_modules/indirect"] = { "version" => "2.0.0" }
      write("package-lock.json", JSON.pretty_generate(lock) + "\n")
    end
    @env["TOOL"] = guard_step("check").fetch("tool")
    @env["VALIDATED_BLOB"] = guard_step("inputs").fetch("validated_blob")
    outputs = guard_step("prepare", success: false)
    assert_match(/kan ikke gjenskapes nøyaktig/, outputs.fetch("reason"))
    refute outputs.key?("lock_blob")
  end

  def test_an_exact_baseline_and_unchanged_lockfile_need_no_artifact
    # Formatting changes exercise both npm calls while leaving the lockfile identical.
    prepare_guard_fixture { File.open(File.join(@repo, "package.json"), "a") { |file| file.puts } }
    @env["TOOL"] = guard_step("check").fetch("tool")
    @env["VALIDATED_BLOB"] = guard_step("inputs").fetch("validated_blob")
    outputs = guard_step("prepare")
    assert_equal "false", outputs.fetch("changed")
    refute outputs.key?("lock_blob")
    assert_equal @env.fetch("VALIDATED_BLOB"), git("hash-object", "--no-filters", File.join(@tmp, "dependenator-baseline", "package-lock.json"))
  end

  # Dependabot changed the package.json of a package in the workspace.
  def test_a_workspace_manifest_update_is_reproduced_from_the_trusted_ancestor
    prepare_guard_fixture(workspace: true) { File.open(File.join(@repo, "packages/app/package.json"), "a") { |file| file.puts } }
    @env["TOOL"] = guard_step("check").fetch("tool")
    @env["VALIDATED_BLOB"] = guard_step("inputs").fetch("validated_blob")
    assert_equal "packages/app/package.json\n", File.read(File.join(@tmp, "dependenator-manifests"))
    outputs = guard_step("prepare")
    refute outputs.key?("lock_blob")
    baseline = File.join(@tmp, "dependenator-baseline")
    assert_equal "packages/app/package.json", git("-C", baseline, "show", "--name-only", "--format=", "HEAD")
  end

  def test_offline_resolver_failure_has_a_reason_for_the_pr_report
    prepare_guard_fixture
    @env["TOOL"] = guard_step("check").fetch("tool")
    @env["VALIDATED_BLOB"] = guard_step("inputs").fetch("validated_blob")
    npm_dir = File.join(@tmp, "unavailable-npm")
    FileUtils.mkdir_p(npm_dir)
    File.write(File.join(npm_dir, "npm"), "#!/bin/sh\nexit 1\n")
    FileUtils.chmod(0o755, File.join(npm_dir, "npm"))
    @env["PATH"] = "#{npm_dir}:#{ENV.fetch('PATH')}"
    outputs = guard_step("prepare", success: false)
    assert_match(/kunne ikke lage lockfila/, outputs.fetch("reason"))
    refute outputs.key?("lock_blob")
  end

  def test_pushes_only_prepared_blob_and_can_retry_after_response_loss
    out, status = run_push
    assert status.success?, out
    first = tip
    assert_equal @env.fetch("PUSHED_SHA"), git("--git-dir=#{@remote}", "rev-parse", "#{first}^")
    assert_equal @env.fetch("LOCKFILE"), git("--git-dir=#{@remote}", "diff", "--name-only", "#{first}^", first)
    assert_equal @env.fetch("LOCK_BLOB"), git("--git-dir=#{@remote}", "rev-parse", "#{first}:package-lock.json")
    out, status = run_push
    assert status.success?, out
    assert_equal first, tip
    assert_equal "head_sha=#{first}", File.read(@env.fetch("GITHUB_OUTPUT")).strip
  end

  def test_existing_lockfile_needs_no_follow_up_commit
    @env["LOCK_BLOB"] = ""
    out, status = run_push
    assert status.success?, out
    assert_equal @env.fetch("PUSHED_SHA"), tip
    assert_equal "head_sha=#{tip}", File.read(@env.fetch("GITHUB_OUTPUT")).strip
  end

  def test_moved_branch_keeps_its_new_head
    git("commit", "--allow-empty", "-qm", "Concurrent change")
    other = git("rev-parse", "HEAD")
    git("push", "--quiet", @remote, "HEAD:refs/heads/#{@branch}")
    git("checkout", "--quiet", "--detach", @env.fetch("PUSHED_SHA"))
    _, status = run_push
    refute status.success?
    assert_equal other, tip
  end

  def test_a_deleted_branch_is_not_recreated
    git("push", "--quiet", @remote, ":refs/heads/#{@branch}")
    _, status = run_push
    refute status.success?
    assert_empty git("--git-dir=#{@remote}", "for-each-ref", "--format=%(refname)", "refs/heads/#{@branch}")
  end

  def test_mismatched_artifact_or_tree_does_not_update_the_branch
    %w[LOCK_BLOB TREE].each do |key|
      expected = @env.fetch(key)
      @env[key] = "0" * 40
      _, status = run_push
      refute status.success?, key
      assert_equal @env.fetch("PUSHED_SHA"), tip
      @env[key] = expected
    end
  end
end

class CodeQLKotlinFallbackWorkflowTest < Minitest::Test
  ROOT = File.expand_path("..", __dir__)

  def workflow(name)
    YAML.safe_load(File.read(File.join(ROOT, "workflows", name))).fetch("jobs")
  end

  def test_scan_uses_one_linked_bundle_and_read_only_jobs
    jobs = workflow("dependency-validation.yaml")
    scan = jobs.fetch("scan")
    assert_equal ["base", "head"], scan.dig("strategy", "matrix", "revision")
    assert_equal "linked", scan.fetch("steps").find { |step| step["uses"].to_s.include?("codeql-action/init@") }.fetch("with").fetch("tools")
    refute_includes jobs.to_s, "nightly"
    assert jobs.values.all? { |job| job.fetch("permissions").values.all? { |level| level == "read" } }
    assert_equal({ "contents" => "read" }, scan.fetch("permissions"))
    scan_build = scan.fetch("steps").find { |step| step.fetch("run", "").include?("./gradlew testClasses") }
    assert_equal({ "JAVA_OPTS" => "-Xmx2g -XX:MaxMetaspaceSize=1g" }, scan_build.fetch("env"))
  end
end

class RestoreReadyTest < Minitest::Test
  RESTORE = LockfileWorkflowTest::JOBS.fetch("restore_ready").fetch("steps").first.fetch("run")
  ANALYSED = "a" * 40
  MOVED = "b" * 40
  # Answers the two API reads from fixtures and applies --jq like gh does.
  FAKE_GH = <<~'BASH'
    #!/usr/bin/env bash
    echo "$*" >> "$GH_LOG"
    [ "$1" = pr ] && exit 0
    filter=""
    data=$FIXTURE_PR
    while [ $# -gt 0 ]; do
      case "$1" in
        --jq) filter=$2; shift ;;
        */commits*) data=$FIXTURE_COMMITS ;;
      esac
      shift
    done
    if [ -n "$filter" ]; then jq -r "$filter" <<< "$data"; else printf '%s\n' "$data"; fi
  BASH

  def setup
    @tmp = Dir.mktmpdir("restore-ready")
    bin = File.join(@tmp, "bin")
    FileUtils.mkdir_p(bin)
    File.write(File.join(bin, "gh"), FAKE_GH)
    File.chmod(0o755, File.join(bin, "gh"))
    @log = File.join(@tmp, "gh.log")
    @env = {
      "PATH" => "#{bin}:#{ENV.fetch("PATH")}", "GH_LOG" => @log,
      "REPO" => "fixture/consumer", "NUMBER" => "7", "ANALYSED" => ANALYSED, "CONVERTED" => "true", "BASE" => "main",
    }
  end

  def teardown
    FileUtils.remove_entry(@tmp)
  end

  def restore(head: MOVED, draft: true, labels: [], authors: ["dependabot[bot]"], converted: "true")
    pr = {
      state: "open", draft: draft, user: { login: "dependabot[bot]" }, base: { ref: "main" },
      head: { sha: head }, labels: labels.map { |name| { name: name } },
    }
    commits = authors.each_with_index.map { |login, index| { sha: format("%040d", index), author: login && { login: login } } }
    fixtures = { "FIXTURE_PR" => JSON.generate(pr), "FIXTURE_COMMITS" => JSON.generate(commits), "CONVERTED" => converted }
    out, status = Open3.capture2e(@env.merge(fixtures), "bash", "-c", RESTORE)
    assert status.success?, out
    File.exist?(@log) ? File.readlines(@log, chomp: true).grep(/\Apr ready/) : []
  end

  def test_a_pr_moved_by_dependabot_is_made_ready_again
    assert_equal ["pr ready 7 --repo fixture/consumer"], restore
  end

  def test_keeps_a_draft_that_this_run_did_not_make_or_that_is_unchanged_handed_over_or_taken_over
    assert_empty restore(converted: "")
    assert_empty restore(head: ANALYSED)
    assert_empty restore(draft: false)
    assert_empty restore(labels: ["dependenator"])
    assert_empty restore(authors: ["dependabot[bot]", "github-actions[bot]"])
    assert_empty restore(authors: [nil])
  end
end
