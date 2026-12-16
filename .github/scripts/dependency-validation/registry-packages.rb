# frozen_string_literal: true

require "json"
require "yaml"

# pnpm 11 and later can put the lockfile for pnpm itself in a document before
# the project's lockfile. safe_load reads only the first document.
def documents(lockfile)
  Psych.parse_stream(lockfile).children.map do |document|
    stream = Psych::Nodes::Stream.new
    stream.children << document
    YAML.safe_load(stream.to_yaml)
  end
end

# Pass only registry package names and exact versions to pnpm store add.
# No PR-provided URLs, scripts, configuration or dependency ranges cross over.
def registry_packages(lockfile, resolutions = {}, baseline: nil)
  parts = documents(lockfile)
  # Do not let an incoming lockfile change how pnpm itself is resolved.
  if baseline
    trusted = documents(baseline)
    unless [1, 2].include?(parts.length) && parts[0...-1] == trusted[0...-1]
      raise "Verktøydelen av pnpm-lock.yaml er endret."
    end
    # A version bump may fetch a new version of an existing private package.
    # New package names (also transitive ones) require an explicit review.
    allowed = trusted.last.fetch("packages", {}).keys.grep(%r{\A@(navikt|nais)/}).map { |spec| spec.rpartition("@").first }
    parts.last.fetch("importers", {}).each_value do |importer|
      %w[configDependencies packageManagerDependencies].each do |key|
        raise "Prosjektet angir #{key} i pnpm-lock.yaml." unless importer.fetch(key, {}) == {}
      end
    end
  end
  packages = parts.map { |document| document.is_a?(Hash) ? document.fetch("packages", {}) : nil }
  raise "Ugyldig packages i pnpm-lock.yaml" unless !packages.empty? && packages.all? { |part| part.is_a?(Hash) }
  packages = packages.reduce({}, :merge)

  number = /(?:0|[1-9]\d{0,14})/
  prerelease = /(?:0|[1-9]\d*|\d*[a-zA-Z-][a-zA-Z0-9-]*)/
  build = /[a-zA-Z0-9-]+/
  version = /#{number}\.#{number}\.#{number}(?:-#{prerelease}(?:\.#{prerelease})*)?(?:\+#{build}(?:\.#{build})*)?/
  packages.keys.grep(%r{\A@(navikt|nais)/}).each do |spec|
    unless %r{\A@(navikt|nais)/[a-z0-9][a-z0-9._-]*@#{version}\z}.match?(spec) && spec.bytesize <= 256
      raise "Forventet en fast versjon av en GitHub-pakke i pnpm-lock.yaml"
    end
    name = spec.rpartition("@").first
    if baseline && !allowed.include?(name)
      raise "GitHub-pakken #{name} finnes ikke i opprinnelig lockfil. Kontroller pakken manuelt før installasjon."
    end
    resolutions[spec] = packages.fetch(spec).fetch("resolution", {})
  end
end

if __FILE__ == $PROGRAM_NAME
  resolutions = {}
  puts registry_packages(STDIN.read, resolutions, baseline: ARGV[1] && File.read(ARGV[1]))
  # Only the tokenless installer reads the lockfile's resolution data.
  File.write(ARGV.first, JSON.generate(resolutions)) if ARGV.first
end
