# frozen_string_literal: true

require "fileutils"
require "minitest/autorun"
require "open3"
require "tmpdir"
require "yaml"

class AgentInstallTest < Minitest::Test
  shared = File.expand_path("../workflows/shared/dependenator.md", __dir__)
  steps = YAML.safe_load(File.read(shared).split(/^---\s*$/, 3).fetch(1)).fetch("pre-agent-steps")
  GUARD = steps.first
  DOWNLOAD = steps.find { |step| step["id"] == "install_tools" }
  CONTEXT = steps.find { |step| step["id"] == "review_context" }
  NODE_VERSION_STEP = steps.find { |step| step["id"] == "node_version" }
  PNPM_SETUP = steps.find { |step| step.fetch("uses", "").start_with?("pnpm/action-setup@") }
  SETUP_NODE = steps.find { |step| step.fetch("uses", "").include?("actions/setup-node@") }
  FLYWAY = steps.find { |step| step["id"] == "flyway_notes" }
  BASE = steps.find { |step| step["id"] == "install_base" }
  INPUTS = steps.find { |step| step["id"] == "install_inputs" }
  PREFETCH = steps.find { |step| step["id"] == "prefetch_pnpm" }
  FROZEN = steps.find { |step| step.fetch("run", "").include?("frozen-pnpm.cjs") }
  NPM = steps.find { |step| step.fetch("run", "").include?("npm ci --ignore-scripts") }
  SELECTOR = File.expand_path("../../actions/automerge/selector", __dir__)
  ACTION = YAML.safe_load(File.read(File.join(SELECTOR, "action.yaml"))).fetch("runs").fetch("steps")
  CHECKOUT = steps.find { |step| step.fetch("run", "").include?('git checkout -B "$HEAD_REF" "$HEAD_SHA"') }.fetch("run")

  def setup
    @root = Dir.mktmpdir("agent-install")
    @repo = File.join(@root, "consumer")
    bin = File.join(@root, "bin")
    FileUtils.mkdir_p([@repo, bin])
    @env = { "PATH" => "#{bin}:#{ENV.fetch('PATH')}", "RUNNER_TEMP" => @root, "DEFAULT_BRANCH" => "main",
             "GITHUB_REF" => "refs/heads/main", "HEAD_REF" => "dependabot/fixture",
             "NODE_VERSION" => "24", "GITHUB_OUTPUT" => File.join(@root, "outputs"),
             "NPM_AUTH_TOKEN" => nil, "GH_TOKEN" => nil, "GITHUB_TOKEN" => nil,
             "pnpm_config_cache_dir" => File.join(@root, "validation-package-cache"),
             "GIT_CONFIG_GLOBAL" => "/dev/null", "GIT_CONFIG_NOSYSTEM" => "1" }
    %w[curl gh corepack npm pnpm].each do |name|
      file = File.join(bin, name)
      File.write(file, "#!/bin/sh\n echo invoked >> \"$RUNNER_TEMP/calls\"\n exit 1\n")
      File.chmod(0o755, file)
    end
    git("init", "-q", "-b", "main")
    git("config", "user.name", "Fixture")
    git("config", "user.email", "fixture@example.invalid")
    File.write(File.join(@repo, ".npmrc"), "registry=https://registry.npmjs.org/\n")
    File.write(File.join(@repo, "package.json"), '{"name":"fixture","version":"1.0.0"}')
    File.write(File.join(@repo, "package-lock.json"), '{"lockfileVersion":3}')
    git("add", ".")
    git("commit", "-qm", "Default configuration")
    @env["GITHUB_SHA"] = git("rev-parse", "HEAD")
    git("switch", "-qc", @env.fetch("HEAD_REF"))
    File.write(File.join(@repo, ".npmrc"), "fund=false\n")
    git("commit", "-qam", "Change repository configuration")
    @env["HEAD_SHA"] = git("rev-parse", "HEAD")
    git("switch", "-q", "main")
    stage_tools
  end

  def teardown
    FileUtils.remove_entry(@root)
  end

  def command(*args)
    output, status = Open3.capture2e(@env, *args, chdir: @repo)
    assert status.success?, output
    output.strip
  end

  def git(*args)
    command("git", *args)
  end

  def test_checks_the_default_checkout_before_setup
    assert_equal "checkout_guard", GUARD.fetch("id")
    git("update-ref", "refs/remotes/origin/#{@env.fetch('HEAD_REF')}", @env.fetch("HEAD_SHA"))
    step_output(GUARD)
    git("switch", "-q", @env.fetch("HEAD_REF"))
    output, status = Open3.capture2e(@env, "bash", "-c", GUARD.fetch("run"), chdir: @repo)
    refute status.success?
    assert_includes output, "standardbranchens commit"
  end

  def test_uses_the_pinned_reader_without_tokens_or_repository_code
    assert_includes BASE.fetch("if"), "**/libs.versions.toml"
    assert_equal File.read(File.join(SELECTOR, "flyway-notes.py")),
                 File.read(File.join(@root, "dependenator-tools/flyway-notes.py"))
    step = FLYWAY
    assert_equal %w[BASE_SHA HEAD_SHA], step.fetch("env").keys.sort
    assert_equal "${{ steps.install_base.outputs.base }}", step.dig("env", "BASE_SHA")
    assert_equal "${{ needs.pre_activation.outputs.head_sha }}", step.dig("env", "HEAD_SHA")
    assert_includes step.fetch("run"), "git diff --no-ext-diff --no-textconv"
    assert_includes step.fetch("run"), 'python3 -I -B "$RUNNER_TEMP/dependenator-tools/flyway-notes.py"'
    assert_equal true, step.fetch("continue-on-error")
  end

  def test_context_is_optional_and_never_publishes_partial_output
    assert_equal "steps.install_tools.outcome == 'success'", CONTEXT.fetch("if")
    assert_equal true, CONTEXT.fetch("continue-on-error")
    assert_equal %w[GH_TOKEN HEAD_SHA PR_NUMBER REPO], CONTEXT.fetch("env").keys.sort
    assert_equal "${{ needs.pre_activation.outputs.head_sha }}", CONTEXT.dig("env", "HEAD_SHA")
    assert_equal "${{ needs.pre_activation.outputs.pr_number }}", CONTEXT.dig("env", "PR_NUMBER")
    refute_includes DOWNLOAD.fetch("if"), "hashFiles"
    dir = File.join(@root, "agent")
    Dir.mkdir(dir)
    tools = File.join(@root, "dependenator-tools")
    %w[ci-evidence.py related-prs.js advisories.js workflow-evidence.js].each do |name|
      assert_equal File.read(File.join(SELECTOR, name)), File.read(File.join(tools, name))
    end
    File.write(File.join(tools, "workflow-evidence.js"), "console.log('{}')")
    File.write(File.join(tools, "advisories.js"), "console.log('[]')")
    File.write(File.join(tools, "ci-evidence.py"), "print('partial output')\nraise SystemExit(1)")
    File.write(File.join(tools, "related-prs.js"), "console.log('[{\"number\":7}]')")
    script = CONTEXT.fetch("run").sub("/tmp/gh-aw/agent", dir)
    output = command("bash", "-c", script)
    assert_includes output, "Mangler tilleggsinformasjon fra ci-evidence"
    refute_includes output, "partial output"
    assert_equal %w[advisories.json related-prs.json workflow-evidence.json], Dir.children(dir).sort
    assert_equal '[{"number":7}]', File.read(File.join(dir, "related-prs.json")).strip
    File.delete(File.join(dir, "related-prs.json"))
    File.write(File.join(tools, "ci-evidence.py"), "print('{\"jobs\":[]}')")
    File.write(File.join(tools, "related-prs.js"), "console.log('invalid json')")
    output = command("bash", "-c", script)
    assert_includes output, "Mangler tilleggsinformasjon fra related-prs"
    assert_equal %w[advisories.json ci-evidence.json workflow-evidence.json], Dir.children(dir).sort
  end

  def test_installs_using_the_selectors_artifact
    assert_equal "${{ needs.pre_activation.outputs.tools_artifact }}", DOWNLOAD.fetch("with").fetch("artifact-ids")
    assert_equal "${{ runner.temp }}/dependenator-tools", DOWNLOAD.fetch("with").fetch("path")
    assert_equal true, DOWNLOAD.fetch("with").fetch("merge-multiple")
    assert_includes DOWNLOAD.fetch("if"), "github.ref == format('refs/heads/{0}', github.event.repository.default_branch)"
    assert_includes DOWNLOAD.fetch("if"), "needs.pre_activation.outputs.tools_artifact != ''"
    assert_includes BASE.fetch("if"), "steps.install_tools.outcome == 'success' && hashFiles("
    assert_equal "steps.install_base.outputs.base != '' && steps.node_version.outcome == 'success'", INPUTS.fetch("if")
    assert_includes NODE_VERSION_STEP.fetch("if"), "hashFiles('pnpm-lock.yaml', 'package-lock.json')"
    assert_equal "steps.node_version.outcome == 'success'", SETUP_NODE.fetch("if")
    assert_equal "steps.install_inputs.outputs.tool == 'pnpm'", PREFETCH.fetch("if")
    assert_equal "steps.install_inputs.outputs.tool == 'npm'", NPM.fetch("if")
    assert_equal "steps.prefetch_pnpm.outputs.ready == 'true'", FROZEN.fetch("if")
    assert_equal "${{ runner.temp }}/validation-packages", PREFETCH.fetch("working-directory")
    assert_equal "${{ github.token }}", PREFETCH.fetch("env").fetch("NPM_AUTH_TOKEN")
    assert_equal PREFETCH.fetch("env").fetch("pnpm_config_cache_dir"), FROZEN.fetch("env").fetch("pnpm_config_cache_dir")
    [INPUTS, FROZEN].each { |step| refute_includes step.fetch("env").to_s, "token" }
    assert_includes NODE_VERSION_STEP.fetch("run"), "node-version.js"
    assert_equal "73e46992e05b19abd31f2f3c20e0e7370d762115", PNPM_SETUP.fetch("uses").split("@").last
    assert_equal false, PNPM_SETUP.fetch("with").fetch("run_install")
    assert_equal "${{ steps.node_version.outputs.version }}", SETUP_NODE.fetch("with").fetch("node-version")
    upload = ACTION.find { |step| step["id"] == "tools" }
    assert_equal "${{ steps.collect.outputs.dir }}", upload.fetch("with").fetch("path")
    assert_equal %w[advisories.js check-pnpm-config.rb ci-evidence.py flyway-notes.py frozen-pnpm.cjs install-pnpm.sh lockfile.sh manifests.js node-version.js
                    package-json.js pnpm-override-lock.rb pnpm-override.js pnpm-override.rb prefetch-pnpm.sh registry-packages.rb related-prs.js workflow-evidence.js workflow-pin.cjs],
                 Dir.children(File.join(@root, "dependenator-tools")).sort

    @env["HEAD_SHA"] = @env.fetch("GITHUB_SHA")
    record_npm
    refute_includes install, "::warning::"
    assert_equal "ci --ignore-scripts --no-audit --no-fund\n", File.read(File.join(@root, "calls"))
  end

  # Dependabot updates the package.json of a package in an npm workspace.
  def test_reproduces_the_lockfile_for_a_workspace_manifest
    manifest = File.join(@repo, "packages/app/package.json")
    FileUtils.mkdir_p(File.dirname(manifest))
    File.write(manifest, '{"name":"app","dependencies":{"left-pad":"1.2.0"}}')
    git("add", ".")
    git("commit", "-qm", "Workspace package")
    @env["GITHUB_SHA"] = git("rev-parse", "HEAD")
    git("switch", "-qC", @env.fetch("HEAD_REF"))
    File.write(manifest, '{"name":"app","dependencies":{"left-pad":"1.3.0"}}')
    File.write(File.join(@repo, "packages/app/index.js"), "module.exports = 1\n")
    git("add", ".")
    git("commit", "-qm", "Bump left-pad")
    @env["HEAD_SHA"] = git("rev-parse", "HEAD")
    git("switch", "-q", "main")
    record_npm
    refute_includes install, "::warning::"
    calls = File.read(File.join(@root, "calls")).lines(chomp: true)
    assert_equal ["install --package-lock=true --package-lock-only --ignore-scripts --no-audit --no-fund",
                  "ci --ignore-scripts --no-audit --no-fund"], calls
    assert_includes File.read(manifest), "1.2.0"
  end

  # The registry can resolve newer versions than Dependabot did. Only the object IDs belong in the log.
  def test_logs_only_hashes_and_skips_when_the_prs_lockfile_cannot_be_reproduced
    manifest = File.join(@repo, "packages/app/package.json")
    FileUtils.mkdir_p(File.dirname(manifest))
    File.write(manifest, '{"name":"app","dependencies":{"left-pad":"1.2.0"}}')
    git("add", ".")
    git("commit", "-qm", "Workspace package")
    @env["GITHUB_SHA"] = git("rev-parse", "HEAD")
    git("switch", "-qC", @env.fetch("HEAD_REF"))
    File.write(manifest, '{"name":"app","dependencies":{"left-pad":"1.3.0"}}')
    File.write(File.join(@repo, "package-lock.json"), '{"lockfileVersion":3,"fromPr":true}')
    git("commit", "-qam", "Bump left-pad")
    @env["HEAD_SHA"] = git("rev-parse", "HEAD")
    git("switch", "-q", "main")
    record_npm
    output = install
    refute_includes output, "fromPr"
    refute_includes output, "lockfileVersion"
    assert_match(/Lockfil i PR-en [0-9a-f]{40}, gjenskapt [0-9a-f]{40}/, output)
    assert_includes output, "Lockfila avviker fra det betrodde pakkeoppsettet"
    assert_equal ["install --package-lock=true --package-lock-only --ignore-scripts --no-audit --no-fund"],
                 File.read(File.join(@root, "calls")).lines(chomp: true)
    assert_equal '{"lockfileVersion":3}', File.read(File.join(@repo, "package-lock.json"))
  end

  def stage_tools
    @env["GITHUB_ACTION_PATH"] = SELECTOR
    step = ACTION.find { |item| item["id"] == "collect" }
    result = step_output(step)
    FileUtils.mv(result.fetch("dir"), File.join(@root, "dependenator-tools"))
  end

  def step_output(step, extra = {}, cwd = @repo)
    target = @env.fetch("GITHUB_OUTPUT")
    File.write(target, "")
    output, status = Open3.capture2e(@env.merge(extra), "bash", "-c", step.fetch("run"), chdir: cwd)
    assert status.success?, output
    @log = @log.to_s + output
    File.readlines(target, chomp: true).map { |line| line.split("=", 2) }.to_h
  end

  def install
    @log = ""
    @env["BASE_SHA"] = step_output(BASE, "GH_TOKEN" => "fixture").fetch("base", nil)
    return @log unless @env["BASE_SHA"]

    case step_output(INPUTS)["tool"]
    when "npm"
      step_output(NPM, "NPM_AUTH_TOKEN" => "fixture")
    when "pnpm"
      prefetch = step_output(PREFETCH, { "NPM_AUTH_TOKEN" => "fixture" }, File.join(@root, "validation-packages"))
      step_output(FROZEN) if prefetch["ready"] == "true"
    end
    @log
  end

  def record_npm
    File.write(File.join(@root, "bin", "npm"), <<~'SH')
      #!/bin/sh
      printf '%s\n' "$*" >> "$RUNNER_TEMP/calls"
    SH
  end

  def test_skips_registry_install_on_pr_configuration_change
    assert_includes install, "Repooppsettet avviker"
    refute File.exist?(File.join(@root, "calls"))
    assert_equal @env.fetch("GITHUB_SHA"), git("rev-parse", "HEAD")
    command("bash", "-c", CHECKOUT)
    assert_equal @env.fetch("HEAD_SHA"), git("rev-parse", "HEAD")
  end

  def test_skips_registry_install_when_the_trusted_node_version_changed
    @env["NODE_VERSION"] = "26"
    assert_includes install, "Node.js-versjonen har endret seg"
    refute File.exist?(File.join(@root, "calls"))
  end

  def test_skips_registry_install_on_a_dispatch_from_another_branch
    @env["GITHUB_REF"] = "refs/heads/pilot"
    assert_includes install, "default-branch"
    refute File.exist?(File.join(@root, "calls"))
  end

  def pnpm_fixture(extra = {})
    git("rm", "-q", "package-lock.json")
    File.write(File.join(@repo, "package.json"), '{"private":true,"packageManager":"pnpm@12.29.0"}')
    File.write(File.join(@repo, "pnpm-workspace.yaml"), "packages: ['apps/*']\nminimumReleaseAge: 4320\n")
    FileUtils.mkdir_p(File.join(@repo, "apps/web"))
    @manifest = File.join(@repo, "apps/web/package.json")
    @lock = File.join(@repo, "pnpm-lock.yaml")
    File.write(@manifest, '{"dependencies":{"@navikt/example":"1.0.0"}}')
    File.write(@lock, "packages: {'@navikt/example@1.0.0': {}}\n")
    git("add", ".")
    git("commit", "-qm", "Trusted workspace")
    @env["GITHUB_SHA"] = git("rev-parse", "HEAD")
    git("switch", "-qC", @env.fetch("HEAD_REF"))
    File.write(@manifest, '{"dependencies":{"@navikt/example":"1.2.3"}}')
    File.write(@lock, <<~YAML)
      lockfileVersion: '9.0'
      packages:
        '@navikt/example@1.2.3':
          resolution:
            integrity: sha512-fixture
            tarball: https://npm.pkg.github.com/download/@navikt/example/1.2.3/abc
        'public@5.4.3':
          resolution: {integrity: sha512-other}
    YAML
    File.write(File.join(@repo, "apps/web/example.js"), "throw Error('PR source')\n")
    extra.each { |file, text| File.write(File.join(@repo, file), text) }
    git("add", ".")
    git("commit", "-qm", "Dependabot chose different transitive versions")
    @env["HEAD_SHA"] = git("rev-parse", "HEAD")
    git("switch", "-q", "main")
    File.write(File.join(@root, "bin", "pnpm"), <<~'SH')
      #!/bin/bash
      set -eu
      if [ "$1" = --version ]; then echo 12.29.0; exit 0; fi
      if [ "$1" = --config.ignore-scripts=true ]; then
        [ "$NPM_AUTH_TOKEN" = fixture ]
        [ ! -e pnpm-lock.yaml ] && [ ! -d .git ] && [ ! -d apps ] || exit 1
        [ "$*" = '--config.ignore-scripts=true --config.ignore-pnpmfile=true store add @navikt/example@1.2.3' ]
        echo prefetch >> "$RUNNER_TEMP/calls"
        [ -z "${PREFETCH_FAIL:-}" ]
        exit 0
      fi
      [ -z "${NPM_AUTH_TOKEN:-}${GH_TOKEN:-}${GITHUB_TOKEN:-}" ]
      [ "$2 $3 $4 $5" = 'install --frozen-lockfile --ignore-scripts --ignore-pnpmfile' ]
      [ ! -e apps/web/example.js ]
      for path in apps/web/package.json pnpm-lock.yaml; do
        [ "$(git hash-object --no-filters -- "$path")" = "$(git rev-parse "$HEAD_SHA:$path")" ]
      done
      mkdir -p node_modules apps/web/node_modules
      echo frozen >> "$RUNNER_TEMP/calls"
      [ -z "${INSTALL_FAIL:-}" ]
    SH
    File.write(File.join(@root, "bin", "curl"), <<~'SH')
      #!/bin/bash
      set -eu
      [ "$NPM_AUTH_TOKEN" = fixture ]
      [ "${!#}" = 'https://npm.pkg.github.com/@navikt%2Fexample' ]
      echo '{"name":"@navikt/example","time":{"1.2.3":"2024-01-01T00:00:00Z"},"versions":{"1.2.3":{"dist":{"integrity":"sha512-fixture","tarball":"https://npm.pkg.github.com/download/@navikt/example/1.2.3/abc"}}}}'
    SH
  end

  def test_pnpm_installs_the_pr_versions_without_re_resolving_or_exposing_the_token
    pnpm_fixture
    refute_includes install, "::warning::"
    assert_equal %w[prefetch frozen], File.readlines(File.join(@root, "calls"), chomp: true)
    assert_equal "packages: {'@navikt/example@1.0.0': {}}\n", File.read(@lock)
    assert_includes File.read(@manifest), "1.0.0"
    command("bash", "-c", CHECKOUT)
    assert_equal @env.fetch("HEAD_SHA"), git("rev-parse", "HEAD")
    assert_includes File.read(@manifest), "1.2.3"
    assert File.directory?(File.join(@repo, "apps/web/node_modules"))
  end

  def test_pnpm_rejects_configuration_changes_before_prefetch
    pnpm_fixture(".npmrc" => "registry=https://example.invalid/\n")
    assert_includes install, "Kunne ikke kontrollere pnpm-oppsettet."
    refute File.exist?(File.join(@root, "calls"))
  end

  def test_pnpm_overlays_the_verified_override_only_for_the_tokenless_install
    git("rm", "-q", "package-lock.json")
    workspace = File.join(@repo, "pnpm-workspace.yaml")
    %w[1.0.0 1.0.1].each do |version|
      File.write(File.join(@repo, "package.json"), %({"packageManager":"pnpm@12.29.0","dependencies":{"example":"#{version}"}}))
      File.write(workspace, "overrides:\n  example: #{version}\n")
      File.write(File.join(@repo, "pnpm-lock.yaml"), <<~YAML)
        lockfileVersion: '9.0'
        overrides: {example: #{version}}
        importers:
          .:
            dependencies:
              example: {specifier: #{version}, version: #{version}}
        packages:
          example@#{version}: {resolution: {integrity: sha512-fixture}}
        snapshots:
          example@#{version}: {}
      YAML
      git("add", ".")
      git("commit", "-qm", "Pin example #{version}")
      if version == "1.0.0"
        @env["GITHUB_SHA"] = git("rev-parse", "HEAD")
        git("switch", "-qC", @env.fetch("HEAD_REF"))
      end
    end
    @env["HEAD_SHA"] = git("rev-parse", "HEAD")
    git("switch", "-q", "main")
    File.write(File.join(@root, "bin", "pnpm"), <<~'SH')
      #!/bin/bash
      set -eu
      [ -z "${NPM_AUTH_TOKEN:-}${GH_TOKEN:-}${GITHUB_TOKEN:-}${NODE_AUTH_TOKEN:-}" ]
      [ "$*" = 'install --frozen-lockfile --ignore-scripts --ignore-pnpmfile' ]
      for path in package.json pnpm-workspace.yaml pnpm-lock.yaml; do
        [ "$(git hash-object --no-filters -- "$path")" = "$(git rev-parse "$HEAD_SHA:$path")" ]
      done
      echo frozen >> "$RUNNER_TEMP/calls"
    SH
    refute_includes install, "::warning::"
    assert_equal ["frozen"], File.readlines(File.join(@root, "calls"), chomp: true)
    assert_equal "", git("status", "--porcelain")
    assert_includes File.read(workspace), "1.0.0"
  end

  def test_pre_agent_can_investigate_a_stale_pin_without_a_registry_token
    git("rm", "-q", "package-lock.json")
    File.write(File.join(@repo, "pnpm-workspace.yaml"), "overrides:\n  example: 1.0.0\n")
    File.write(File.join(@repo, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\noverrides: {example: 1.0.0}\npackages: {}\n")
    manifest = File.join(@repo, "package.json")
    File.write(manifest, '{"packageManager":"pnpm@12.29.0","devDependencies":{"example":"1.0.0"}}')
    git("add", ".")
    git("commit", "-qm", "Pinned example")
    @env["GITHUB_SHA"] = git("rev-parse", "HEAD")
    git("switch", "-qC", @env.fetch("HEAD_REF"))
    File.write(manifest, File.read(manifest).sub("1.0.0", "1.0.1"))
    git("commit", "-qam", "Update example")
    @env["HEAD_SHA"] = git("rev-parse", "HEAD")
    git("switch", "-q", "main")
    @env["BASE_SHA"] = @env.fetch("GITHUB_SHA")
    assert_equal "pnpm", step_output(INPUTS)["tool"]
    assert_equal "package.json\n", File.read(File.join(@root, "validation-manifests"))
    refute File.exist?(File.join(@root, "calls"))
  end

  def test_new_private_package_never_enters_the_authenticated_step
    pnpm_fixture
    git("switch", "-q", @env.fetch("HEAD_REF"))
    File.write(@lock, File.read(@lock).sub("@navikt/example", "@navikt/new"))
    git("commit", "-qam", "Transitive dependency")
    @env["HEAD_SHA"] = git("rev-parse", "HEAD")
    git("switch", "-q", "main")
    assert_includes install, "@navikt/new finnes ikke i opprinnelig lockfil"
    refute File.exist?(File.join(@root, "calls"))
  end

  def test_failed_prefetch_stops_before_frozen_install
    pnpm_fixture
    @env["PREFETCH_FAIL"] = "1"
    assert_includes install, "Kunne ikke hente GitHub-pakkene"
    assert_equal ["prefetch"], File.readlines(File.join(@root, "calls"), chomp: true)
  end

  def test_failed_install_leaves_no_partial_dependencies
    pnpm_fixture
    @env["INSTALL_FAIL"] = "1"
    assert_includes install, "pnpm-installasjonen feilet."
    assert_equal %w[prefetch frozen], File.readlines(File.join(@root, "calls"), chomp: true)
    assert_empty Dir.glob(File.join(@repo, "**/node_modules"))
    assert_equal "", git("status", "--porcelain")
  end
end
