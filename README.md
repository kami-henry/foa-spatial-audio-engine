# FOA Spatial Audio Engine 

Real-time **First-Order Ambisonics (ACN/SN3D)** to **Dual-Band MagLS HRTF** binaural decoder built in zero-dependency vanilla HTML, CSS, JavaScript, and the Web Audio API.

## Why It Matters
Standard least-squares Ambisonic decoding creates high-frequency phase cancellation (comb filtering) above ~680–1,500 Hz when rendered to headphones. **Magnitude Least Squares (MagLS)** solves this by preserving accurate spherical-head timing cues (ITD) at low frequencies while relaxing phase matching above the crossover to preserve clean level cues (ILD) and elevation timbre.

## Architecture Highlights
- **Strict ACN / SN3D B-Format Bus:** `0: W` (Omni), `1: Y` (Left/Right), `2: Z` (Up/Down), `3: X` (Front/Back)
- **8-Corner Virtual Cube Decoder:** Toggle live between **Max-rE** (`dirWeight = 1.0`, eliminating rear anti-phase leakage) and **Basic Projection** (`1.732`)
- **Dual-Band MagLS Rendering:**
  - *Low Band (`< f_c`):* Woodworth-Schlosberg spherical-head Interaural Time Delay (`DelayNode`)
  - *High Band (`> f_c`):* Magnitude-only head-shadow low-pass filtering (ILD) + pinna elevation shelving (`BiquadFilterNode`)
- **Browser HRTF Reference:** Parallel 8-node `PannerNode` (`panningModel = "HRTF"`) bus for instant A/B comparison
- **Excitation & Telemetry Suite:** `30 ms` broadband logarithmic chirp (`200 Hz–8 kHz`), loop pulse burst, pink noise generator, auto-orbit, interactive 2D azimuth radar, and real-time speaker gain / rear-leakage meters
- **Local-First & Zero Dependencies:** Runs 100% client-side with zero external libraries, CDNs, or network telemetry

## Quick Start
1. Open the live demo via GitHub Pages (or open `index.html` locally in any modern browser).
2. Put on headphones and click **Start Audio Engine**.
3. Turn on **Loop Pulse Burst** and **Auto-Orbit**, then toggle between **Synthetic ITD/LPF (MagLS)** and **Browser HRTF** while sweeping **Elevation** and switching **Max-rE** vs. **Basic Projection**.

## Integration Hook
Exposes `window.FOASpatialEngine.setSourceAngles(azimuthDeg, elevationDeg)` and `getState()` for standalone steering from external telemetry or spatial coordinate sources.
