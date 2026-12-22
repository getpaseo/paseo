# Shared tree-sitter code-highlighting wiring for both podspecs
# (EnrichedMarkdownCore in the monorepo, ReactNativeEnrichedMarkdown when
# published without the core pod). Podspecs are imperative Ruby that own their
# own source_files/defines/header paths, so unlike Android there is no build
# ownership problem: this computes exactly what to add.
#
# Only lib.c (the runtime) and each selected grammar's parser.c/scanner.c are
# compiled; every other vendored .c/.h is include-only and resolves through
# quoted relative includes, so the shared HEADER_SEARCH_PATHS never carries a
# grammar dir or tree-sitter/src (which would collide grammar parser.h files).
#
# Which grammars compile is NOT decided here: resolve-highlight-config.mjs owns the
# policy (enable flag, language list, default-vs-custom registry) for iOS, Android and
# desktop GPUI alike. This file only locates its inputs and turns the result into
# podspec sources, defines and header paths.

require 'json'
require 'open3'
require 'pathname'

module EnrichedMarkdownConfig
  @warnings_emitted = {}

  def self.warn_once(key, message)
    return if @warnings_emitted[key]
    @warnings_emitted[key] = true
    Pod::UI.warn message
  end

  # The consumer app's package.json "enriched-markdown" block is the build-time
  # source of truth for feature toggles (mirrors the Android build.gradle and
  # react-native-worklets). It is read from the Podfile's installation root --
  # "<app>/package.json", one level above the "<app>/ios" dir CocoaPods installs
  # into -- so in a monorepo it resolves to the app being built, not the workspace
  # root. Per-app config therefore works; the download side (postinstall) is a
  # separate, install-time decision. ENV vars remain a deprecated fallback.
  #
  # A cheap accessor over the memoized package.json (see consumer_package_json), so both
  # this file (code highlighting) and the main podspec (math) can read it without re-parsing.
  def self.consumer_config
    config = consumer_package_json['enriched-markdown']
    config.is_a?(Hash) ? config : {}
  end

  # A filesystem-safe identifier for the app being built, derived from its package.json
  # "name" (falling back to the app directory name). It keys the per-app generated
  # code-highlight registry (generated-<slug>) so that, in a hoisted monorepo, two apps
  # with different custom language sets each get their own registry instead of clobbering
  # a single shared one.
  def self.consumer_app_slug
    name = consumer_package_json['name'].to_s
    name = File.basename(File.dirname(Pod::Config.instance.installation_root.to_s)) if name.empty?
    slug = name.gsub(%r{[^A-Za-z0-9._-]+}, '-').gsub(/\A-+|-+\z/, '')
    slug.empty? ? 'app' : slug
  end

  def self.consumer_package_json
    return @consumer_package_json if defined?(@consumer_package_json)
    @consumer_package_json = load_consumer_package_json
  end

  # "<app>/package.json", one level above the "<app>/ios" dir CocoaPods installs into.
  def self.consumer_package_json_path
    File.join(Pod::Config.instance.installation_root.to_s, '..', 'package.json')
  end

  def self.load_consumer_package_json
    path = consumer_package_json_path
    return {} unless File.exist?(path)
    JSON.parse(File.read(path))
  rescue StandardError => e
    Pod::UI.warn "[ReactNativeEnrichedMarkdown] could not read the app package.json " \
      "(#{e.message}); using defaults."
    {}
  end
end

module EnrichedMarkdownCodeHighlight
  # podspec_dir is the directory of the including podspec; cpp is reached at
  # "<podspec_dir>/cpp" (real files when published).
  def self.config(podspec_dir)
    # A custom language set regenerates its registry into a per-app dir
    # (generated-<app-slug>), never the committed default-set registry in vendor/generated.
    # Keying by app (not by "generated-custom") means two apps in a hoisted monorepo with
    # different custom sets each get their own registry instead of clobbering a single
    # shared one -- which would leave the other app linking a mismatched grammar list.
    custom_registry_dir = File.join(podspec_dir, "cpp/highlight/vendor/generated-#{EnrichedMarkdownConfig.consumer_app_slug}")
    resolved = resolve(podspec_dir, custom_registry_dir)
    return disabled unless resolved['enabled']

    vendor = File.join(podspec_dir, 'cpp/highlight/vendor')
    generated_rel = Pathname.new(File.realpath(resolved['generatedDir']))
                            .relative_path_from(Pathname.new(File.realpath(podspec_dir))).to_s

    sources = [
      'cpp/highlight/vendor/tree-sitter/src/lib.c',
      "#{generated_rel}/generated_registry.cpp",
    ]
    resolved['languages'].each do |lang|
      sources << "cpp/highlight/vendor/grammars/#{lang}/parser.c"
      if File.exist?(File.join(vendor, "grammars/#{lang}/scanner.c"))
        sources << "cpp/highlight/vendor/grammars/#{lang}/scanner.c"
      end
    end

    {
      enabled: true,
      source_files: sources,
      defines: ' ENRICHED_MARKDOWN_CODE_HIGHLIGHT=1',
      header_paths: [
        'cpp/highlight/vendor/tree-sitter/include',
        generated_rel,
      ],
    }
  end

  def self.disabled
    { enabled: false, source_files: [], defines: '', header_paths: [] }
  end

  # Runs the shared resolver and returns its parsed result. Its warnings (deprecated
  # ENV fallbacks) surface through CocoaPods; its errors abort the install.
  def self.resolve(podspec_dir, custom_registry_dir)
    args = [
      File.join(podspec_dir, 'cpp/highlight/resolve-highlight-config.mjs'),
      '--app-package-json', EnrichedMarkdownConfig.consumer_package_json_path,
      '--custom-registry-dir', custom_registry_dir,
    ]
    env_enable = ENV['ENRICHED_MARKDOWN_ENABLE_CODE_HIGHLIGHT']
    args += ['--legacy-enable', env_enable] if env_enable
    env_langs = ENV['ENRICHED_MARKDOWN_CODE_HIGHLIGHT_LANGUAGES']
    args += ['--legacy-languages', env_langs] if env_langs && !env_langs.empty?

    stdout, stderr, status = Open3.capture3('node', *args)
    raise stderr.strip unless status.success?
    Pod::UI.warn stderr.strip unless stderr.strip.empty?
    JSON.parse(stdout)
  end
end
