Pod::Spec.new do |s|
  s.name           = 'PaseoCompression'
  s.version        = '0.1.0'
  s.summary        = 'Native stateless deflate-raw frame codec for Paseo'
  s.description    = 'Streams RFC 1951 deflate-raw encode/decode via Apple Compression.framework with strict maxOutputBytes caps'
  s.license        = 'Apache-2.0'
  s.author         = 'Paseo'
  s.homepage       = 'https://paseo.sh'
  s.platforms      = { :ios => '15.1' }
  s.swift_version  = '5.4'
  s.source         = { :path => '.' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'
  s.libraries      = 'compression'

  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_COMPILATION_MODE' => 'wholemodule'
  }

  s.source_files = "**/*.{h,m,swift}"
  s.exclude_files = "Tests/**/*.{h,m,swift}"

  s.test_spec 'Tests' do |test_spec|
    test_spec.source_files = 'Tests/**/*.{h,m,swift}'
  end
end
