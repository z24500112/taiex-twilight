// Applies the saved colour theme before the page first paints, so that a light
// page never flashes dark. The site's Content-Security-Policy admits only
// same-origin scripts, so this runs from its own file in <head>.
// web/src/theme.ts keeps the same rules once the app is running.
(function () {
  var choice = 'dark'
  try {
    var saved = localStorage.getItem('twstock:theme')
    if (saved === 'dark' || saved === 'light' || saved === 'system') choice = saved
  } catch (e) { /* storage unavailable: the default */ }
  var light = choice === 'light' ||
    (choice === 'system' && !!window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches)
  var root = document.documentElement
  root.setAttribute('data-theme', light ? 'light' : 'dark')
  root.setAttribute('data-theme-choice', choice)
  var meta = document.querySelector('meta[name="theme-color"]')
  if (meta) meta.setAttribute('content', light ? '#f3f5f8' : '#0c1018')
})()
