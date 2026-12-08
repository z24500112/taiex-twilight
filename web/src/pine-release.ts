/// <reference types="vite/client" />

// The advanced analysis was released on 2026-12-08: the production build
// carries it, and builds only once the release checks of pine-compatibility.md
// pass (pine-release is the same build under its former name).
// Each mode is compared on its own so that the build folds the result to a
// constant: every mode then emits the same bundle.
export const pinePreviewEnabled = import.meta.env.DEV || import.meta.env.MODE === 'pine-preview' ||
  import.meta.env.MODE === 'pine-release' || import.meta.env.MODE === 'production'
