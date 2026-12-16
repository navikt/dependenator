# frozen_string_literal: true

require "json"

# An analysis can complete successfully and still report security findings.
# Read the report in the same job. Never echo source snippets or alert text.
module CodeQLReport
  LANGUAGES = %w[actions javascript python ruby].freeze

  def self.check(directory, language)
    raise "Ukjent CodeQL-språk" unless LANGUAGES.include?(language)

    path = File.join(directory, "#{language}.sarif")
    raise "Mangler CodeQL-rapport for #{language}" unless File.file?(path) && !File.symlink?(path)

    runs = JSON.parse(File.read(path)).fetch("runs")
    raise "Tom CodeQL-rapport" unless runs.is_a?(Array) && !runs.empty?

    runs.each do |run|
      tool = run.fetch("tool")
      queries = tool.fetch("extensions").any? { |pack| pack["name"] == "codeql/#{language}-queries" }
      invocations = run.fetch("invocations")
      unless tool.dig("driver", "name") == "CodeQL" && queries && invocations.is_a?(Array) &&
             !invocations.empty? && invocations.all? { |item| item["executionSuccessful"] == true }
        raise "Ufullstendig eller feil CodeQL-analyse for #{language}"
      end

      results = run.fetch("results")
      raise "Ugyldig resultatliste" unless results.is_a?(Array)
      next if results.empty?

      details = results.first(20).map do |result|
        location = result.dig("locations", 0, "physicalLocation") || {}
        file = location.dig("artifactLocation", "uri")
        line = location.dig("region", "startLine")
        [result["ruleId"], file, line].map { |s| s.to_s.gsub(%r{[^a-zA-Z0-9_./-]}, "?")[0, 180] }.join(" ")
      end
      raise "CodeQL fant #{results.size} avvik i #{language}\n#{details.join("\n")}"
    end
  rescue JSON::ParserError, KeyError, TypeError, NoMethodError
    raise "CodeQL-rapporten for #{language} er ugyldig"
  end
end

if $PROGRAM_NAME == __FILE__
  begin
    CodeQLReport.check(*ARGV)
    puts "CodeQL fullført uten funn for #{ARGV.last}."
  rescue RuntimeError => e
    abort e.message
  end
end
