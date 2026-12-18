Pod::Spec.new do |s|
  s.name           = 'PaseoTerminal'
  s.version        = '0.1.0'
  s.summary        = 'Native terminal renderer for Paseo'
  s.description    = 'Shapes and paints terminal frames on the terminal cell grid'
  s.license        = 'Apache-2.0'
  s.author         = 'Paseo'
  s.homepage       = 'https://paseo.sh'
  s.platforms      = { :ios => '15.1' }
  s.swift_version  = '5.4'
  s.source         = { :path => '.' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'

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
