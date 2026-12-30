import { SYMBOLS } from '../doodle/art.ts';
import { undrawable } from '../doodle/glyphs.ts';
import type { DoodleOptions, Leftovers, LetterCase } from '../doodle/layout.ts';

interface DoodleFieldsProps {
    options: DoodleOptions;
    dropped: string[];
    onChange: (options: DoodleOptions) => void;
    onReset: () => void;
}

type SliderKey = 'textSize' | 'symbolAmount' | 'pen' | 'messiness' | 'reliability';

const VERSIONS = [4, 5, 6, 7, 8, 9, 10, 12, 14, 16, 18, 20];

const toggled = <T,>(items: T[], item: T) =>
    items.includes(item) ? items.filter(other => other !== item) : [...items, item];

function Slider(props: {
    label: string;
    value: number;
    min?: number;
    max?: number;
    step?: number;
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
    const missing = undrawable(`${options.text}${options.typedSymbols}`);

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
                    Can’t draw {missing.join(' ')}, so it’s left out.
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
            <div className="field">
                <span id="doodle-symbols">Emoji to use</span>
                <ul className="doodle-symbols" aria-labelledby="doodle-symbols">
                    {SYMBOLS.map(char => (
                        <li key={char}>
                            <button
                                type="button"
                                aria-pressed={options.symbols.includes(char)}
                                onClick={() => set({ symbols: toggled(options.symbols, char) })}
                            >
                                {char}
                            </button>
                        </li>
                    ))}
                </ul>
                <div className="button-row">
                    <button
                        type="button"
                        className="button small"
                        onClick={() => set({ symbols: [...SYMBOLS] })}
                    >
                        All
                    </button>
                    <button
                        type="button"
                        className="button small"
                        onClick={() => set({ symbols: [] })}
                    >
                        None
                    </button>
                </div>
            </div>
            <label className="field">
                <span>Your own emoji or small words</span>
                <input
                    type="text"
                    maxLength={100}
                    placeholder="🦆 🧋 :3 wow"
                    value={options.typedSymbols}
                    onChange={e => set({ typedSymbols: e.target.value })}
                />
            </label>
            <div className="field-row">
                <Slider label="Amount of emoji" {...slider('symbolAmount')} />
                <label className="field">
                    <span>Leftover squares</span>
                    <select
                        value={options.leftovers}
                        onChange={e => set({ leftovers: e.target.value as Leftovers })}
                    >
                        <option value="dots">Dots</option>
                        <option value="symbols">Tiny emoji</option>
                        <option value="both">Both</option>
                    </select>
                </label>
            </div>
            <div className="field-row">
                <Slider label="Pen width" min={0.5} max={1} step={0.05} {...slider('pen')} />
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
