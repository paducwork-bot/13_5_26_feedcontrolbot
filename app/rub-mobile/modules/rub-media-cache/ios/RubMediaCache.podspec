Pod::Spec.new do |s|
  s.name = 'RubMediaCache'
  s.version = '1.0.0'
  s.summary = 'Bounded background downloads for the Rub WebView media cache'
  s.homepage = 'https://rub.onlydict.com'
  s.author = 'Rub'
  s.license = { :type => 'Proprietary' }
  s.platform = :ios, '16.4'
  s.swift_version = '5.9'
  s.source = { :path => '.' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.source_files = '*.swift'
end
