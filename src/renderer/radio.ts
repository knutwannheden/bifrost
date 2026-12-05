import { useEffect, useRef, useSyncExternalStore } from 'react';
import type { RadioConfig } from '../shared/types';
import { useApp } from './context/AppContext';
import { levelBars } from './utils/level-bars';

export interface RadioView {
  stations: string[];
  /** Why the channels file gave no stations, or why the station did not play. */
  problem: string;
  channel: number;
  playing: boolean;
  title: string;
  bars: string;
  volume: number;
}

const SILENT = ' '.repeat(8);
const METER_MS = 66;
const VOLUME_SAVE_MS = 500;

let view: RadioView = { stations: [], problem: '', channel: 0, playing: false, title: '', bars: SILENT, volume: 1 };
const listeners = new Set<() => void>();
function update(patch: Partial<RadioView>) {
  view = { ...view, ...patch };
  for (const listener of listeners) listener();
  syncMediaSession();
}

let audio: HTMLAudioElement | null = null;
let context: AudioContext | null = null;
let analyser: AnalyserNode | null = null;
let meterTimer: ReturnType<typeof setInterval> | null = null;
let volumeTimer: ReturnType<typeof setTimeout> | null = null;
let persist: (patch: Partial<RadioConfig>) => void = () => {};

function element(): HTMLAudioElement {
  if (audio) return audio;
  audio = new Audio();
  audio.crossOrigin = 'anonymous';
  audio.volume = view.volume;
  audio.addEventListener('error', () => {
    if (view.playing) update({ problem: 'The station did not answer', bars: SILENT });
  });
  context = new AudioContext();
  analyser = context.createAnalyser();
  analyser.fftSize = 2048;
  context.createMediaElementSource(audio).connect(analyser).connect(context.destination);
  return audio;
}

/** Each start fetches the stream afresh, so playing picks up at the live edge rather than where it paused. */
function start(): void {
  const player = element();
  player.src = `bifrost-radio://station/${view.channel}?at=${Date.now()}`;
  update({ playing: true, problem: '', title: '' });
  void player.play().catch(() => {});
  void context?.resume();
  meterTimer ??= setInterval(drawMeter, METER_MS);
}

function stop(): void {
  if (audio) {
    audio.pause();
    // Dropping the source ends the download, and with it the relay's fetch of the station.
    audio.removeAttribute('src');
    audio.load();
  }
  if (meterTimer) clearInterval(meterTimer);
  meterTimer = null;
  update({ playing: false, bars: SILENT });
}

function drawMeter(): void {
  if (!analyser || document.hidden) return;
  const bins = new Float32Array(analyser.frequencyBinCount);
  analyser.getFloatFrequencyData(bins);
  const bars = levelBars(bins, analyser.context.sampleRate);
  if (bars !== view.bars) update({ bars });
}

/** The channels file is read again on every switch, so its edits apply at once. */
async function loadStations(): Promise<string[]> {
  const result = await window.bifrost.radioStations();
  if ('error' in result) {
    update({ stations: [], problem: result.error });
    return [];
  }
  update({ stations: result.names, problem: '' });
  return result.names;
}

export const radio = {
  togglePlay(): void {
    if (view.playing) stop();
    else start();
    persist({ playing: view.playing });
  },
  async tune(channel: number): Promise<void> {
    const stations = await loadStations();
    if (stations.length === 0) return;
    update({ channel: (channel + stations.length) % stations.length, title: '' });
    persist({ channel: view.channel });
    if (view.playing) start();
  },
  step(by: 1 | -1): Promise<void> {
    return radio.tune(view.channel + by);
  },
  setVolume(volume: number): void {
    if (audio) audio.volume = volume;
    update({ volume });
    if (volumeTimer) clearTimeout(volumeTimer);
    volumeTimer = setTimeout(() => persist({ volume }), VOLUME_SAVE_MS);
  },
};

function syncMediaSession(): void {
  if (!('mediaSession' in navigator)) return;
  const station = view.stations[view.channel] ?? '';
  navigator.mediaSession.metadata = new MediaMetadata({ title: view.title || station, artist: station });
  navigator.mediaSession.playbackState = view.playing ? 'playing' : 'paused';
}

function bindMediaKeys(): void {
  if (!('mediaSession' in navigator)) return;
  navigator.mediaSession.setActionHandler('play', () => !view.playing && radio.togglePlay());
  navigator.mediaSession.setActionHandler('pause', () => view.playing && radio.togglePlay());
  navigator.mediaSession.setActionHandler('previoustrack', () => void radio.step(-1));
  navigator.mediaSession.setActionHandler('nexttrack', () => void radio.step(1));
}

export function useRadio(): RadioView {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => view,
  );
}

/**
 * Runs the radio from the settings, at the app's root so hiding the sidebar
 * leaves it playing. It resumes at start when it was playing.
 */
export function useRadioSetup(): void {
  const { state, dispatch } = useApp();
  const config = state.config;
  const configRef = useRef(config);
  configRef.current = config;
  const file = config?.radio?.channelsFile;
  const restored = useRef(false);

  useEffect(() => {
    persist = (patch) => {
      const current = configRef.current;
      if (!current) return;
      const updated = { ...current, radio: { ...current.radio, ...patch } };
      dispatch({ type: 'SET_CONFIG', config: updated });
      window.bifrost.saveConfig(updated);
    };
    bindMediaKeys();
    return window.bifrost.onRadioTitle((title) => update({ title }));
  }, [dispatch]);

  useEffect(() => {
    if (!file) {
      stop();
      return;
    }
    void loadStations().then((stations) => {
      if (restored.current || stations.length === 0) return;
      restored.current = true;
      const saved = configRef.current?.radio;
      update({ channel: Math.min(saved?.channel ?? 0, stations.length - 1), volume: saved?.volume ?? 1 });
      if (saved?.playing) start();
    });
  }, [file]);
}
