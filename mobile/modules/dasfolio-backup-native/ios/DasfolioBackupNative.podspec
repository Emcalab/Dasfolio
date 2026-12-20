Pod::Spec.new do |s|
  s.name           = 'DasfolioBackupNative'
  s.version        = '1.0.0'
  s.summary        = 'Local PhotoKit no-iCloud & Wi-Fi-only chunk upload native module for Dasfolio'
  s.description    = 'Inspects locally available PHAssetResource files without triggering iCloud downloads and enforces OS-level Wi-Fi-only chunk uploads.'
  s.author         = 'Dasfolio'
  s.homepage       = 'https://github.com/Emcalab/Dasfolio'
  s.platforms      = { :ios => '16.4' }
  s.source         = { :git => '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'

  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_COMPILATION_MODE' => 'wholemodule'
  }

  s.source_files = "**/*.{h,m,mm,swift,hpp,cpp}"
end
