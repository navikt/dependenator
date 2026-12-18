# frozen_string_literal: true

require "json"
require "psych"

# Read scalars as written. No object construction, aliases or duplicate keys.
def read_node(node, depth = 0)
  raise if depth > 48 || node.alias? || node.anchor || node.tag
  case node
  when Psych::Nodes::Scalar
    node.value
  when Psych::Nodes::Sequence
    node.children.map { |child| read_node(child, depth + 1) }
  when Psych::Nodes::Mapping
    values = {}
    node.children.each_slice(2) do |key, child|
      raise unless key.scalar? && !key.anchor && !key.tag && !values.key?(key.value)
      values[key.value] = read_node(child, depth + 1)
    end
    values
  else
    raise
  end
end

def documents(text)
  stream = Psych.parse_stream(text)
  raise unless [1, 2].include?(stream.children.size)
  stream.children.map { |doc| read_node(doc.root) }
end

begin
  pin = JSON.parse(ARGV.fetch(0))
  directory = ARGV.fetch(1, ".")
  name = pin.fetch("name")
  target = pin.fetch("to")
  before = documents(STDIN.read)
  after = documents(File.read(File.join(directory, "pnpm-lock.yaml")))
  # pnpm 12 can prepend a separate lock for the package manager.
  lock = after.pop
  original = before.pop
  raise unless before == after && lock.fetch("lockfileVersion") == "9.0"
  overrides = original.fetch("overrides")
  raise unless overrides.fetch(name) == pin.fetch("from") && lock.fetch("overrides") == overrides.merge(name => target)

  manifest = JSON.parse(File.read(File.join(directory, "package.json")))
  root = lock.fetch("importers").fetch(".")
  sections = %w[dependencies devDependencies optionalDependencies]
  matches = sections.select { |section| root.fetch(section, {}).key?(name) }
  raise unless matches.size == 1 && manifest.dig(matches.first, name) == target
  entry = root.dig(matches.first, name)
  version = entry.fetch("version")
  # A peer suffix is part of the snapshot key, not the registry version.
  raise unless entry.fetch("specifier") == target && version.match?(/\A#{Regexp.escape(target)}(?:\(\S+\))?\z/)
  raise unless lock.dig("packages", "#{name}@#{target}", "resolution", "integrity").is_a?(String)
  raise unless lock.dig("snapshots", "#{name}@#{version}").is_a?(Hash)
rescue StandardError
  abort "::error::pnpm-lock.yaml bekrefter ikke en entydig oppdatering av den godkjente overstyringen."
end
