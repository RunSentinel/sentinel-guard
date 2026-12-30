'use strict'

// Minimal synchronous bootstrap loaded before site.css to prevent theme flash.
;(function () {
  var theme = 'dark'
  try {
    var saved = localStorage.getItem('sentinel-site-theme')
    if (saved === 'light' || saved === 'dark') {
      theme = saved
    } else if (window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches) {
      theme = 'light'
    }
  } catch (e) {}
  document.documentElement.dataset.theme = theme
})()
