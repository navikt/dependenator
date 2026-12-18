# frozen_string_literal: true

# Inspect syntax nodes before constructing a mapping. Loading YAML as a hash
# first would silently discard duplicate keys, anchors and source positions.
require "json"
require "psych"

def inspect_node(node, depth = 0)
  raise if depth > 64 || node.anchor || node.tag

  case node
  when Psych::Nodes::Mapping
    pairs = {}
    node.children.each_slice(2) do |key, value|
      raise unless key.is_a?(Psych::Nodes::Scalar) && key.start_line == key.end_line
      raise if key.tag || key.anchor || key.value == "<<" || pairs.key?(key.value)
      # A YAML 1.1 parser may coerce an unquoted key differently from pnpm.
      raise if key.plain && (key.value !~ /\A[a-zA-Z_]/ || key.value.match?(/\A(?:yes|no|true|false|null|on|off)\z/i))

      pairs[key.value] = inspect_node(value, depth + 1)
    end
    pairs
  when Psych::Nodes::Sequence
    node.children.each { |child| inspect_node(child, depth + 1) }
    nil
  when Psych::Nodes::Scalar
    node
  else
    raise
  end
end

def masked(source, name, expected)
  raise if source.match?(/[\x00\u0085\u2028\u2029\uFEFF]|\r(?!\n)/)

  docs = Psych.parse_stream(source).children
  raise unless docs.length == 1 && docs.first.root.is_a?(Psych::Nodes::Mapping)

  root = docs.first.root
  settings = inspect_node(root)
  raise if settings.keys.any? { |k| %w[pnpmfile globalpnpmfile configdependencies hooks].include?(k.downcase.delete("-_")) }

  key, mapping = root.children.each_slice(2).find { |k, _| k.value == "overrides" }
  raise unless mapping.is_a?(Psych::Nodes::Mapping) && mapping.style == Psych::Nodes::Mapping::BLOCK

  pins = settings.fetch("overrides")
  raise unless pins.is_a?(Hash) && pins.keys.all? { |k| k.match?(%r{\A(?:@[a-z0-9][a-z0-9._-]*/)?[a-z0-9][a-z0-9._-]*\z}) }

  value = pins.fetch(name)
  raise unless value.is_a?(Psych::Nodes::Scalar) && value.value == expected && value.start_line == value.end_line

  # A single literal key and value on one line. Keep quotes, surrounding
  # whitespace, comments and every other byte, including the line ending.
  lines = source.lines
  # A note about compatibility or production incidents may be the reason
  # for a pin. Leave annotated overrides to the team, including shared notes.
  header = key.start_line
  raise unless lines.fetch(header).match?(/\A(?:overrides|'overrides'|"overrides"): *\r?\n\z/)
  raise if header.positive? && lines[header - 1].lstrip.start_with?("#")
  last = mapping.children.last.end_line
  section = lines[header..last]
  raise if section.any? { |text| text.include?("#") }
  line = lines.fetch(value.start_line)
  key = Regexp.escape(name)
  raise unless line[0...value.start_column].match?(/\A +(?:#{key}|"#{key}"|'#{key}'): +\z/)

  literal = line[value.start_column...value.end_column]
  raise unless [expected, "'#{expected}'", %("#{expected}")].include?(literal)

  line[value.start_column...value.end_column] = literal.sub(expected, "\0")
  lines.join
end

begin
  change = JSON.parse(STDIN.read)
  name = change.fetch("name")
  before = masked(change.fetch("before"), name, change.fetch("from"))
  after = masked(change.fetch("after"), name, change.fetch("to"))
  exit 1 unless before == after
rescue StandardError
  exit 1
end
