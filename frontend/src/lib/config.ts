/** Build-time settings (Vite inlines import.meta.env at build). */
export const API_BASE_URL = (import.meta.env.VITE_API_BASE_URL ?? 'http://localhost:8001').replace(/\/$/, '')

/** Dev-only helpers (simulated DNS). Never enable in a production build. */
export const DEV_TOOLS = import.meta.env.VITE_DEV_TOOLS === 'true'
