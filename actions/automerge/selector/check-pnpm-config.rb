# frozen_string_literal: true

# Run from the checkout whose pnpm configuration would be used. Skipping hooks
# can give a different dependency graph, so reject such projects before pnpm
# reads any configuration or resolves config dependencies.
require "json"
require "yaml"

def reject(message)
  abort "::error::#{message}"
end

def read_config(path)
  reject("#{path} må være en vanlig fil.") if File.symlink?(path) || !File.file?(path)
  File.read(path)
end

# Corepack may take its executable from either declaration. Accept an exact
# registry version, optionally followed by a Corepack integrity hash.
def pinned_version?(value)
  return false unless value.is_a?(String)
  version, separator, integrity = value.partition("+")
  number = /(?:0|[1-9]\d*)/
  prerelease = /(?:0|[1-9]\d*|\d*[A-Za-z-][A-Za-z0-9-]*)/
  return false unless /\A#{number}\.#{number}\.#{number}(?:-#{prerelease}(?:\.#{prerelease})*)?\z/.match?(version)
  return true if separator.empty?

  hash = /\Asha(224|256|384|512)\.([0-9a-fA-F]+)\z/.match(integrity)
  hash && hash[2].length == hash[1].to_i / 4
end

def check_manager(manifest)
  if manifest.key?("packageManager")
    manager = manifest["packageManager"]
    unless manager.is_a?(String) && manager.start_with?("pnpm@") && pinned_version?(manager.delete_prefix("pnpm@"))
      reject("packageManager må angi en fast pnpm-versjon fra registryet.")
    end
  end
  engine = manifest.dig("devEngines", "packageManager")
  return if engine.nil?
  unless engine.is_a?(Hash) && engine["name"] == "pnpm" && (!engine.key?("version") || pinned_version?(engine["version"]))
    reject("devEngines.packageManager må angi pnpm med en valgfri, fast versjon fra registryet.")
  end
end

def hook_setting?(key)
  %w[pnpmfile globalpnpmfile configdependencies].include?(key.to_s.downcase.delete("-_"))
end

def check_settings(settings, path)
  return if settings.nil?
  reject("Ugyldig konfigurasjon i #{path}.") unless settings.is_a?(Hash)
  if settings.keys.any? { |key| hook_setting?(key) }
    reject("#{path} konfigurerer pnpm-hooks eller configDependencies.")
  end
end

# A frozen lock can satisfy the override while still installing yesterday's
# version of a dependency just updated in package.json. Only compare changed
# direct dependencies and literal package keys in the trusted configuration.
def check_overrides(manifest, candidate, pins)
  %w[dependencies devDependencies].each do |section|
    candidate.fetch(section, {}).each do |name, requested|
      next if requested == manifest.dig(section, name)
      next unless pins.any? { |map| pinned_version?(map[name]) && map[name] != requested }

      reject("En fast pnpm-overstyring avviker fra den oppdaterte avhengigheten i package.json. Kontroller faktisk versjon før review.")
    end
  end
end

# Git cat-file --batch frames each manifest as a header, bytes and one LF.
# A missing object, a truncated response or an incomplete pair must stop us.
def read_manifest
  header = STDIN.gets&.match(/\A[0-9a-f]{40} blob (\d+)\n\z/)
  reject("Mangler et bekreftet package.json-objekt.") unless header
  size = header[1].to_i
  bytes = STDIN.read(size)
  reject("Ufullstendig package.json-objekt.") unless bytes&.bytesize == size && STDIN.read(1) == "\n"
  JSON.parse(bytes)
end

if Dir.children(".").any? { |name| name.match?(/\A\.?pnpmfile\.[cm]?js\z/) }
  reject("Repoet inneholder en pnpmfile.")
end

begin
  manifest = JSON.parse(read_config("package.json"))
  check_manager(manifest)
  check_settings(manifest.fetch("pnpm", nil), "package.json")
  workspace = "pnpm-workspace.yaml"
  if File.exist?(workspace) || File.symlink?(workspace)
    settings = YAML.safe_load(read_config(workspace), aliases: true)
    check_settings(settings, workspace)
  end
  if ARGV == ["--validate-manifests"]
    pins = [settings&.fetch("overrides", nil), manifest.dig("pnpm", "overrides")].compact
    STDIN.binmode
    reject("Mangler package.json til kontroll.") if STDIN.eof?
    check_overrides(read_manifest, read_manifest, pins) until STDIN.eof?
  end
  if File.exist?(".npmrc") || File.symlink?(".npmrc")
    read_config(".npmrc").each_line do |line|
      key = line.partition("=").first.strip.sub(/\A(["'])(.*)\1\z/, '\2').delete_suffix("[]")
      reject(".npmrc konfigurerer pnpm-hooks eller configDependencies.") if hook_setting?(key)
    end
  end
rescue Psych::Exception, JSON::ParserError, TypeError, NoMethodError
  reject("Kunne ikke lese pnpm-konfigurasjonen.")
end
