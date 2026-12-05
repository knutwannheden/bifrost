/** dhr's bands, an octave wide around each centre. */
const BANDS_HZ = [60, 150, 400, 1000, 2400, 5000, 9000, 14000];
const LEVELS = ' ▁▂▃▄▅▆▇█';
// Set against real stations, whose mid bands then sit around the middle of the meter.
const FLOOR_DB = -66;
const CEILING_DB = -26;

/** The meter's eight bars from an analyser's frequency bins, in decibels from 0 Hz to half the sample rate. */
export function levelBars(decibels: Float32Array, sampleRate: number): string {
  const binHz = sampleRate / 2 / decibels.length;
  return BANDS_HZ.map((centre) => {
    const low = Math.max(1, Math.floor(centre / Math.SQRT2 / binHz));
    const high = Math.min(decibels.length - 1, Math.ceil((centre * Math.SQRT2) / binHz));
    let power = 0;
    for (let bin = low; bin <= high; bin++) power += 10 ** (decibels[bin] / 10);
    const level = 10 * Math.log10(power);
    const t = Math.min(1, Math.max(0, (level - FLOOR_DB) / (CEILING_DB - FLOOR_DB)));
    return LEVELS[Math.round(t * (LEVELS.length - 1))];
  }).join('');
}
