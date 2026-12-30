import { CAP, SYMBOL_NAMES, symbolStrokes, undrawable } from '../doodle/glyphs.ts';
import { type DoodleOptions, type LetterCase, MARKS } from '../doodle/layout.ts';

interface DoodleFieldsProps {
    options: DoodleOptions;
    dropped: string[];
    onChange: (options: DoodleOptions) => void;
    onReset: () => void;
}

type SliderKey = 'textSize' | 'extraAmount' | 'symbolAmount' | 'pen' | 'messiness' | 'reliability';

const VERSIONS = [4, 5, 6, 7, 8, 9, 10, 12, 14, 16, 18, 20];

const toggled = <T,>(items: T[], item: T) =>
    items.includes(item) ? items.filter(other => other !== item) : [...items, item];

const symbolPaths = new Map(
    SYMBOL_NAMES.map(name => [
        name,
        symbolStrokes(name)
            .map(
                stroke => `M${stroke.map(([x, y]) => `${x.toFixed(1)} ${y.toFixed(1)}`).join('L')}`
            )
            .join('')
    ])
);

function Slider(props: {
    label: string;
    value: number;
    min?: number;
    max?: number;
    step?: number;
    disabled?: boolean;
    onChange: (value: number) => void;
}) {
    return (
        <label className="field">
            <span>{props.label}</span>
            <input
                type="range"
                min={props.min ?? 0}
                max={props.max ?? 100}
                step={props.step ?? 5}
                disabled={props.disabled}
                value={props.value}
                onChange={e => props.onChange(Number(e.target.value))}
            />
        </label>
    );
}

export function DoodleFields({ options, dropped, onChange, onReset }: DoodleFieldsProps) {
    const set = (change: Partial<DoodleOptions>) => onChange({ ...options, ...change });
    const slider = (key: SliderKey) => ({
        value: options[key],
        onChange: (value: number) => set({ [key]: value })
    });
    const missing = undrawable(`${options.text}${options.extraText}${options.typedSymbols}`);

    return (
        <>
            <label className="field">
                <span>Your words</span>
                <textarea
                    rows={2}
                    maxLength={200}
                    value={options.text}
                    onChange={e => set({ text: e.target.value })}
                />
            </label>
            {missing.length > 0 && (
                <p className="warn doodle-note">
                    Can’t handwrite {missing.join(' ')}, so it’s left out.
                </p>
            )}
            {dropped.length > 0 && (
                <p className="warn doodle-note">
                    No room for “{dropped.join(' ')}”. Try fewer words or a more detailed code.
                </p>
            )}
            <div className="field-row">
                <Slider label="Text size" min={40} {...slider('textSize')} />
                <label className="field">
                    <span>Letters</span>
                    <select
                        value={options.letterCase}
                        onChange={e => set({ letterCase: e.target.value as LetterCase })}
                    >
                        <option value="typed">As typed</option>
                        <option value="mixed">MiXeD</option>
                        <option value="upper">UPPERCASE</option>
                        <option value="lower">lowercase</option>
                    </select>
                </label>
            </div>
            <label className="checkbox">
                <input
                    type="checkbox"
                    checked={options.underline}
                    onChange={e => set({ underline: e.target.checked })}
                />
                <span>Underline</span>
            </label>
            <label className="field">
                <span>Words for the gaps</span>
                <input
                    type="text"
                    maxLength={200}
                    placeholder="wow look here"
                    value={options.extraText}
                    onChange={e => set({ extraText: e.target.value })}
                />
            </label>
            <div className="field-row">
                <Slider
                    label="Room for gap words"
                    disabled={!options.extraText.trim()}
                    {...slider('extraAmount')}
                />
                <Slider label="Symbols" {...slider('symbolAmount')} />
            </div>
            <div className="field">
                <span id="doodle-symbols">Which symbols</span>
                <ul className="chips" aria-labelledby="doodle-symbols">
                    {SYMBOL_NAMES.map(name => (
                        <li key={name}>
                            <button
                                type="button"
                                className="chip doodle-symbol"
                                aria-label={name}
                                title={name}
                                aria-pressed={options.symbols.includes(name)}
                                onClick={() => set({ symbols: toggled(options.symbols, name) })}
                            >
                                <svg viewBox={`-1 -1 ${CAP + 2} ${CAP + 2}`} aria-hidden="true">
                                    <path d={symbolPaths.get(name)} />
                                </svg>
                            </button>
                        </li>
                    ))}
                </ul>
            </div>
            <label className="field">
                <span>Typed symbols</span>
                <input
                    type="text"
                    maxLength={100}
                    placeholder="^^ :3 <3 xD"
                    value={options.typedSymbols}
                    onChange={e => set({ typedSymbols: e.target.value })}
                />
            </label>
            <div className="field">
                <span id="doodle-marks">Leftover squares become</span>
                <ul className="chips" aria-labelledby="doodle-marks">
                    {MARKS.map(mark => (
                        <li key={mark}>
                            <button
                                type="button"
                                className="chip"
                                aria-pressed={options.marks.includes(mark)}
                                onClick={() => set({ marks: toggled(options.marks, mark) })}
                            >
                                {mark}
                            </button>
                        </li>
                    ))}
                </ul>
            </div>
            <div className="field-row">
                <Slider label="Pen width" min={0.35} max={0.7} step={0.05} {...slider('pen')} />
                <Slider label="Messiness" {...slider('messiness')} />
            </div>
            <div className="field-row">
                <Slider label="Neater ↔ easier to scan" {...slider('reliability')} />
                <label className="field">
                    <span>Detail</span>
                    <select
                        value={options.version}
                        onChange={e => set({ version: Number(e.target.value) })}
                    >
                        <option value={0}>Automatic</option>
                        {VERSIONS.map(version => (
                            <option key={version} value={version}>
                                {version * 4 + 17} × {version * 4 + 17} squares
                            </option>
                        ))}
                    </select>
                </label>
            </div>
            <div className="button-row">
                <button
                    type="button"
                    className="button small"
                    onClick={() => set({ seed: options.seed + 1 })}
                >
                    Draw it again
                </button>
                <button type="button" className="button small" onClick={onReset}>
                    Reset
                </button>
            </div>
        </>
    );
}
