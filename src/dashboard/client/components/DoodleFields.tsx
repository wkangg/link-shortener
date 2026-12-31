import { CAP, SYMBOL_NAMES, symbolStrokes, undrawable } from '../doodle/glyphs.ts';
import type { DoodleOptions, Layout, Leftovers, LetterCase } from '../doodle/layout.ts';
import { MAX_TEXT, MAX_TYPED } from '../doodle/saved.ts';

interface DoodleFieldsProps {
    options: DoodleOptions;
    dropped: string[];
    /** Whether emoji are left out because their font didn't load. */
    lacksEmoji: boolean;
    /** Squares along each side of the code as drawn, 0 until it is. */
    size: number;
    onChange: (options: DoodleOptions) => void;
    onReset: () => void;
}

type SliderKey = 'textSize' | 'symbolAmount' | 'pen' | 'messiness' | 'reliability';

const VERSIONS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 14, 16, 18, 20];

const toggled = <T,>(items: T[], item: T) =>
    items.includes(item) ? items.filter(other => other !== item) : [...items, item];

const symbolPaths = SYMBOL_NAMES.map(name => ({
    name,
    path: symbolStrokes(name)
        .map(stroke => `M${stroke.map(([x, y]) => `${x.toFixed(1)} ${y.toFixed(1)}`).join('L')}`)
        .join('')
}));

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

export function DoodleFields({
    options,
    dropped,
    lacksEmoji,
    size,
    onChange,
    onReset
}: DoodleFieldsProps) {
    const set = (change: Partial<DoodleOptions>) => onChange({ ...options, ...change });
    const slider = (key: SliderKey) => ({
        value: options[key],
        onChange: (value: number) => set({ [key]: value })
    });
    // Capitals can be drawn for some letters that can't: ß becomes SS.
    const written = options.letterCase === 'upper' ? options.text.toUpperCase() : options.text;
    const missing = undrawable(`${written}${options.typedSymbols}`);

    return (
        <>
            <label className="field">
                <span>Your words</span>
                <textarea
                    rows={2}
                    maxLength={MAX_TEXT}
                    value={options.text}
                    onChange={e => set({ text: e.target.value })}
                />
            </label>
            {missing.length > 0 && (
                <p className="warn doodle-note">
                    Can’t draw {missing.join(' ')}, so it’s left out.
                </p>
            )}
            {lacksEmoji && (
                <p className="warn doodle-note">
                    Emoji couldn’t load, so they’re left out. Redraw to try again.
                </p>
            )}
            {dropped.length > 0 && (
                <p className="warn doodle-note">
                    No room for “{dropped.join(' ')}”. Try fewer words or a more detailed code.
                </p>
            )}
            <div className="field-row">
                <label className="field">
                    <span>Layout</span>
                    <select
                        value={options.layout}
                        onChange={e => set({ layout: e.target.value as Layout })}
                    >
                        <option value="fill">Fill the code</option>
                        <option value="block">Keep words together</option>
                    </select>
                </label>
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
            {options.layout === 'fill' ? (
                <label className="checkbox">
                    <input
                        type="checkbox"
                        checked={options.splitWords}
                        onChange={e => set({ splitWords: e.target.checked })}
                    />
                    <span>Split words across lines</span>
                </label>
            ) : (
                <>
                    <Slider label="Text size" min={40} {...slider('textSize')} />
                    <label className="checkbox">
                        <input
                            type="checkbox"
                            checked={options.underline}
                            onChange={e => set({ underline: e.target.checked })}
                        />
                        <span>Underline</span>
                    </label>
                </>
            )}
            <div className="field">
                <span id="doodle-symbols">Symbols to use</span>
                <ul className="doodle-symbols" aria-labelledby="doodle-symbols">
                    {symbolPaths.map(({ name, path }) => (
                        <li key={name}>
                            <button
                                type="button"
                                aria-label={name}
                                title={name}
                                aria-pressed={options.symbols.includes(name)}
                                onClick={() => set({ symbols: toggled(options.symbols, name) })}
                            >
                                <svg viewBox={`-1 -1 ${CAP + 2} ${CAP + 2}`} aria-hidden="true">
                                    <path d={path} />
                                </svg>
                            </button>
                        </li>
                    ))}
                </ul>
                <div className="button-row">
                    <button
                        type="button"
                        className="button small"
                        onClick={() => set({ symbols: [...SYMBOL_NAMES] })}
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
                    maxLength={MAX_TYPED}
                    placeholder="🦆 🧋 :3 wow"
                    value={options.typedSymbols}
                    onChange={e => set({ typedSymbols: e.target.value })}
                />
            </label>
            <div className="field-row">
                <Slider label="Large drawings" {...slider('symbolAmount')} />
                <label className="field">
                    <span>Leftover squares</span>
                    <select
                        value={options.leftovers}
                        onChange={e => set({ leftovers: e.target.value as Leftovers })}
                    >
                        <option value="squiggles">Squiggles</option>
                        <option value="drawings">Small drawings</option>
                        <option value="dots">Dots</option>
                        <option value="both">Drawings and dots</option>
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
            {options.version > 0 && size > options.version * 4 + 17 && (
                <p className="warn doodle-note">
                    This link, or your words or emoji, need more detail, so the code is {size} ×{' '}
                    {size}.
                </p>
            )}
            <div className="button-row">
                <button type="button" className="button small" onClick={onReset}>
                    Reset
                </button>
            </div>
        </>
    );
}
