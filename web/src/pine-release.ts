/// <reference types="vite/client" />

// A preview build is explicit. The normal production build stays gated until the
// version, dataset and execution checks in pine-compatibility.md pass.
export const pinePreviewEnabled = import.meta.env.DEV || import.meta.env.MODE === 'pine-preview' || import.meta.env.MODE === 'pine-release'
