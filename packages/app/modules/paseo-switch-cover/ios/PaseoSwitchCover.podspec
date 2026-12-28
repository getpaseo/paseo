Pod::Spec.new do |s|
  s.name           = 'PaseoSwitchCover'
  s.version        = '0.1.0'
  s.summary        = 'Mount-synchronized native workspace switch cover for Paseo'
  s.description    = 'Lifts the workspace switch cover atomically inside the content frame mount transaction before draw'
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

  s.source_files = '**/*.swift'
end
