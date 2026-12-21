// Import this first, so this checkout's settings are in process.env before any module reads it.
import { loadCheckoutSettings } from './checkout-settings.js'

loadCheckoutSettings()
