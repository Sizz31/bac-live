# BAC Live

A mobile-first, dark-themed static web app for live Blood Alcohol Concentration (BAC) estimation, Australian standard drink tracking, and private local daily history — ready for iOS Safari **Add to Home Screen**.

## Features

- **Live BAC Hero & Gauge (updates every second)**: Colour-coded SVG radial gauge to 3 decimal places with a `0.05%` Australian legal limit marker, plus live stat tiles (Est. Peak BAC & time, Est. Time to Under 0.05%, Est. Sober Time, Total AU Standard Drinks) and a live Chart.js BAC-over-time curve with dashed `0.05%` and `Now` markers.
- **1-Tap Saved Drinks & Sip Tracking**: Pre-populated with Australian sizes (Full-Strength 375 mL 4.8%, Mid-Strength 375 mL 3.5%, Premix Can 375 mL 5.0%, Schooner 425 mL 4.8%, Wine Glass 150 mL 13%, Spirit Shot 30 mL 40%), active "Currently Drinking" timer with auto-finish, custom drink form, and inline-editable session log.
- **Widmark Convolution Simulation**: Minute-by-minute simulation convolving each drink's `[startTime, endTime]` interval with the absorption window and subtracting elimination continuously, interpolated to the exact second.
- **Safari-Friendly Persistence & Daily History**: Stores profile, saved drinks, and history locally in IndexedDB (with `localStorage` fallback), automatic daily grouping with 7-day and 30-day totals/averages, and 1-tap JSON Export/Import backup.

## Disclaimer

**BAC Live provides estimates only.** Never use this app to decide whether it is safe or legal to drive or operate machinery. Individual metabolism varies widely; always use a calibrated breathalyser or plan alternative transport.
