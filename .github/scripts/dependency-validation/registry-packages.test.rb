# frozen_string_literal: true

require "minitest/autorun"
require "json"
require "tmpdir"
require_relative "registry-packages"

class RegistryPackagesTest < Minitest::Test
  def test_only_exact_private_specs_enter_the_authenticated_step
    lock = {
      "packages" => {
        "@navikt/example@2.0.0" => { "resolution" => { "tarball" => "https://example.invalid/override" } },
        "@navikt/example@2.0.1-rc.1" => {},
        "@nais/apm@1.2.3" => {},
        "public@1.0.0" => {},
        "@other/package@1.0.0" => {}
      },
      "snapshots" => { "@navikt/not-a-package@1.0.0" => {} }
    }
    assert_equal %w[@navikt/example@2.0.0 @navikt/example@2.0.1-rc.1 @nais/apm@1.2.3], registry_packages(lock.to_yaml)
  end

  def test_reads_every_document_in_a_pnpm_lockfile
    manager = { "lockfileVersion" => "9.0", "packages" => { "@pnpm/exe@12.4.1" => {} } }
    project = { "lockfileVersion" => "9.0", "packages" => { "@navikt/example@1.0.0" => {} } }
    assert_equal %w[@navikt/example@1.0.0], registry_packages(manager.to_yaml + project.to_yaml)
  end

  def test_only_the_project_lock_may_change
    tool = { "packages" => { "pnpm@12.29.0" => {} } }.to_yaml
    base = { "packages" => { "@navikt/example@1.0.0" => {} } }.to_yaml
    project = { "packages" => { "@navikt/example@2.0.0" => {} } }.to_yaml
    assert_equal ["@navikt/example@2.0.0"], registry_packages(tool + project, baseline: tool + base)
    assert_raises(RuntimeError) { registry_packages(project, baseline: tool + base) }
    assert_raises(RuntimeError) { registry_packages(tool + project, baseline: base) }
    assert_raises(RuntimeError) { registry_packages(tool.sub("12.29.0", "12.29.1") + project, baseline: tool + base) }
    injected = { "importers" => { "." => { "configDependencies" => { "hook" => "1.0.0" } } } }
    assert_raises(RuntimeError) { registry_packages(injected.to_yaml, baseline: base) }
  end

  def test_only_known_private_package_names_can_be_prefetched
    base = { "packages" => { "@navikt/example@1.0.0" => {} } }.to_yaml
    %w[@navikt/new @nais/example @navikt/example-extended].each do |name|
      pr = { "packages" => { "#{name}@2.0.0" => {} } }.to_yaml
      error = assert_raises(RuntimeError) { registry_packages(pr, baseline: base) }
      assert_includes error.message, "#{name} finnes ikke i opprinnelig lockfil"
    end
    assert_equal [], registry_packages("packages: {public@1.0.0: {}}", baseline: base)
  end

  def test_rejects_ranges_urls_and_extra_command_arguments
    ["latest", "^1.2.3", "1.2.3-01", "1.2.9007199254740992", "1.2.3 --registry=other", "1.2.3\n--offline",
     "https://example.invalid/file.tgz", "file:../something", "1.2.3(foo@4)"].each do |version|
      lock = { "packages" => { "@navikt/example@#{version}" => {} } }
      assert_raises(RuntimeError) { registry_packages(lock.to_yaml) }
    end
  end

  def test_rejects_yaml_objects_and_aliases
    assert_raises(Psych::DisallowedClass) { registry_packages("packages: !ruby/object:Object {}") }
    assert_raises(Psych::Exception) { registry_packages("other: &source {}\npackages: *source") }
  end

  def test_prefetch_preserves_the_registry_timestamps_for_both_versions
    Dir.mktmpdir do |dir|
      File.write("#{dir}/packages", "@navikt/example@1.0.0\n@navikt/example@2.0.0\n")
      File.write("#{dir}/pnpm", "#!/bin/sh\n[ \"$1\" = \"--version\" ] && { echo 11.3.0; exit 0; }\nexit 0\n")
      File.write("#{dir}/curl", <<~'SH')
        #!/bin/sh
        case "$*" in *fixture*) exit 1 ;; esac
        read -r header
        test "$header" = 'Authorization: Bearer fixture' || exit 1
        for url do :; done
        test "$url" = 'https://npm.pkg.github.com/@navikt%2Fexample' || exit 1
        echo '{"name":"@navikt/example","time":{"1.0.0":"2024-01-01T00:00:00Z","2.0.0":"2026-12-04T00:00:00Z"}}'
      SH
      File.chmod(0o755, "#{dir}/pnpm", "#{dir}/curl")
      env = { "PATH" => "#{dir}:#{ENV.fetch("PATH")}", "NPM_AUTH_TOKEN" => "fixture", "pnpm_config_cache_dir" => dir }
      assert system(env, "bash", File.join(__dir__, "prefetch-pnpm.sh"), chdir: dir)
      file = "#{dir}/v11/metadata-full/npm.pkg.github.com/@navikt/example.jsonl"
      _, metadata = File.readlines(file, chomp: true)
      assert_equal({ "1.0.0" => "2024-01-01T00:00:00Z", "2.0.0" => "2026-12-04T00:00:00Z" }, JSON.parse(metadata)["time"])
    end
  end
end
