import { radio, useRadio } from '../radio';

const BUTTON = 'text-secondary hover:text-primary transition-colors leading-none px-0.5';

export default function RadioPlayer() {
  const { stations, problem, channel, playing, title, bars, volume } = useRadio();
  const station = stations[channel];

  return (
    <div className="shrink-0 border-t border-border-default px-2 py-1.5 text-xs">
      <div className="flex items-center gap-1">
        <button type="button" title="Previous station" className={BUTTON} onClick={() => void radio.step(-1)}>
          ⏮
        </button>
        <button type="button" title={playing ? 'Pause' : 'Play'} className={BUTTON} onClick={radio.togglePlay}>
          {playing ? '⏸' : '▶'}
        </button>
        <button type="button" title="Next station" className={BUTTON} onClick={() => void radio.step(1)}>
          ⏭
        </button>
        <select
          value={channel}
          title="Station"
          onChange={(e) => void radio.tune(Number(e.target.value))}
          className="ml-1 min-w-0 flex-1 truncate bg-transparent text-primary font-semibold focus:outline-hidden cursor-pointer"
        >
          {stations.map((name, i) => (
            <option key={`${i}:${name}`} value={i}>
              {name}
            </option>
          ))}
        </select>
      </div>
      <div className={`mt-0.5 truncate ${problem ? 'text-danger' : 'text-secondary'}`} title={problem || title}>
        {problem || title || (station && playing ? station : ' ')}
      </div>
      <div className="mt-0.5 flex items-center gap-2">
        <span className="font-mono text-accent-hover whitespace-pre leading-none">{bars}</span>
        <input
          type="range"
          min={0}
          max={1}
          step={0.05}
          value={volume}
          title={`Volume ${Math.round(volume * 100)}%`}
          onChange={(e) => radio.setVolume(Number(e.target.value))}
          className="ml-auto w-20 accent-accent"
        />
      </div>
    </div>
  );
}
