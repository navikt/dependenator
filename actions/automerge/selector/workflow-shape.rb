# frozen_string_literal: true

# Read syntax only. Never construct Ruby objects from tags in a workflow.
# A small supported subset is sufficient. Everything else needs normal review.
require "psych"
require "json"

def read_node(node, depth = 0)
  exit 1 if depth > 24 || node.alias? || node.anchor || node.tag
  case node
  when Psych::Nodes::Mapping
    result = {}
    node.children.each_slice(2) do |k, v|
      exit 1 unless k.scalar? && !k.anchor && !k.tag && k.value.match?(/\A[a-zA-Z0-9_-]+\z/)
      key = k.value.downcase
      exit 1 if result.key?(key) || key == "secrets"
      result[key] = read_node(v, depth + 1)
    end
    result
  when Psych::Nodes::Sequence
    node.children.map { |v| read_node(v, depth + 1) }
  when Psych::Nodes::Scalar
    exit 1 if node.value.match?(/\bsecrets\b/i)
    node.value
  else
    exit 1
  end
end

def workflow(text)
  stream = Psych.parse_stream(text)
  exit 1 unless stream.children.size == 1
  read_node(stream.children.first.root)
end

# Verify the changed line really is the job's uses key in both callers.
# A line in a comment or block scalar is not a reusable workflow call.
data = JSON.parse(STDIN.read)
if data.key?("before")
  jobs = %w[before after].map do |key|
    w = workflow(data.fetch(key))
    names = w.fetch("jobs").select { |_, job| job.is_a?(Hash) && job["uses"] == data.fetch(key + "_uses") }.keys
    exit 1 unless names.size == 1
    names.first
  end
  exit 1 unless jobs.first == jobs.last
  exit 0
end

# No nested workflows, local actions, scripts, dynamic references or checkouts
# from the workflow repository. Input substitutions in step parameters are OK.
text = data.fetch("called")
exit 1 if text.match?(/\\|github\.|workflow_sha|workflow_ref|\.\/|secrets/i)
exit 1 if text.gsub(/\$\{\{ *inputs\.[a-zA-Z0-9_-]+ *\}\}/, "").include?("$")
called = workflow(text)
exit 1 unless called.fetch("on").keys == ["workflow_call"]
jobs = called.fetch("jobs")
exit 1 if jobs.empty?
jobs.each_value do |job|
  exit 1 unless (job.keys - %w[name runs-on timeout-minutes permissions steps]).empty?
  steps = job.fetch("steps")
  exit 1 if steps.empty?
  steps.each do |step|
    exit 1 unless (step.keys - %w[name id uses with]).empty?
    exit 1 unless step.fetch("uses").match?(%r{\A[a-zA-Z0-9_-]+(?:/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*)+@[a-f0-9]{40}\z})
    inputs = step.fetch("with", {})
    exit 1 unless (inputs.keys & %w[ref repository]).empty? && inputs.values.all? { |value| value.is_a?(String) }
  end
end
