import { useEffect, useState } from 'react';
import { renderSVG } from 'uqr';

import { type Doodle, doodles, doodleSvg } from '../doodle/draw.ts';
import { loadEmoji } from '../doodle/emoji.ts';
import type { DoodleOptions } from '../doodle/layout.ts';
import { drawnLink } from '../doodle/link.ts';
import type { Ecc } from '../doodle/matrix.ts';
import { DEFAULT_DOODLE, savedDoodle, saveDoodle } from '../doodle/saved.ts';
import { Dialog } from './Dialog.tsx';
import { DoodleFields } from './DoodleFields.tsx';
import { useToast } from './Toast.tsx';

interface QrDialogProps {
    shortUrl: string;
    slug: string;
    onClose: () => void;
}

const svgDataUrl = (svg: string) => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;

function previewUrl(svg: string, modules: number) {
    if (!modules) return svgDataUrl(svg);
    // Opening the image in a tab loses the dialog's CSS. Keep the standalone
    // drawing near preview size, with whole pixels per module.
    const side = modules * Math.max(PIXELS_PER_SQUARE, Math.round(400 / modules));
    return svgDataUrl(svg.replace('<svg ', `<svg width="${side}" height="${side}" `));
}

function pngBlob(svg: string, size: number): Promise<Blob> {
    return new Promise((resolve, reject) => {
        const img = new Image();
        img.addEventListener('load', () => {
            const canvas = document.createElement('canvas');
            canvas.width = size;
            canvas.height = size;
            const ctx = canvas.getContext('2d');
            if (!ctx) {
                reject(new Error('Canvas is not available'));
                return;
            }
            ctx.imageSmoothingEnabled = false;
            ctx.drawImage(img, 0, 0, size, size);
            canvas.toBlob(blob => {
                if (blob) resolve(blob);
                else reject(new Error('Could not render PNG'));
            }, 'image/png');
        });
        img.addEventListener('error', () => reject(new Error('Could not render QR image')));
        img.src = svgDataUrl(svg);
    });
}

function download(blob: Blob, filename: string) {
    const url = URL.createObjectURL(blob);
    const a = Object.assign(document.createElement('a'), { href: url, download: filename });
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const PNG_SIZES = [256, 512, 1024, 2048];
/** Smaller than this, a scanner can't tell the squares under handwriting apart. */
const PIXELS_PER_SQUARE = 6;

const REDRAW_DELAY_MS = 150;

/** Browsers wait 4 ms or more between nested timers, so each starts steps for this long. */
const STEPS_MS = 10;

interface Drawn {
    doodle: Doodle | null;
    error: string | null;
    lacksEmoji: boolean;
    link: string;
    options: DoodleOptions;
}

function useDoodle(link: string, options: DoodleOptions, enabled: boolean) {
    const [drawn, setDrawn] = useState<Drawn | null>(null);
    useEffect(() => {
        if (!enabled) return;
        const steps = doodles(link, options);
        let lacksEmoji = false;
        const finish = (doodle: Doodle | null, error: string | null) =>
            setDrawn({ doodle, error, lacksEmoji, link, options });
        const step = () => {
            try {
                const until = performance.now() + STEPS_MS;
                let next = steps.next();
                while (!next.done && performance.now() < until) next = steps.next();
                if (next.done) finish(next.value, null);
                else timer = setTimeout(step, 0);
            } catch (error) {
                finish(null, error instanceof Error ? error.message : 'Could not draw this');
            }
        };
        let stopped = false;
        let timer = setTimeout(() => {
            void loadEmoji(`${options.text} ${options.typedSymbols}`).then(loaded => {
                lacksEmoji = !loaded;
                if (!stopped) step();
            });
        }, REDRAW_DELAY_MS);
        return () => {
            stopped = true;
            clearTimeout(timer);
        };
    }, [link, options, enabled]);
    const isCurrent = drawn?.options === options && drawn.link === link;
    return { drawn, pending: enabled && !isCurrent };
}

export function QrDialog({ shortUrl, slug, onClose }: QrDialogProps) {
    const toast = useToast();
    const [ecc, setEcc] = useState<Ecc>('M');
    const [size, setSize] = useState(1024);
    const [fg, setFg] = useState('#000000');
    const [bg, setBg] = useState('#ffffff');
    const [margin, setMargin] = useState(2);
    const [handwritten, setHandwritten] = useState(false);
    const [showSquares, setShowSquares] = useState(false);
    const [doodleOptions, setDoodleOptions] = useState(savedDoodle);

    // `?qr`, or a `+` at the end, makes scans show up as their own source in analytics.
    const target = handwritten ? drawnLink(shortUrl, slug) : `${shortUrl}?qr`;
    const { drawn, pending } = useDoodle(target, doodleOptions, handwritten);
    const plainSvg = () =>
        renderSVG(target, {
            ecc,
            border: margin,
            pixelSize: 10,
            blackColor: fg,
            whiteColor: bg
        });
    const look = { border: margin, color: fg, background: bg };
    const svg = handwritten ? drawn?.doodle && doodleSvg(drawn.doodle, look) : plainSvg();
    // Only for looking at: downloads and copies never have the marks.
    const preview =
        handwritten && showSquares && drawn?.doodle
            ? doodleSvg(drawn.doodle, { ...look, marks: true })
            : svg;
    const changeDoodle = (options: DoodleOptions) => {
        setDoodleOptions(options);
        saveDoodle(options);
    };
    const squares = (handwritten && drawn?.doodle?.size) || 0;
    const sizes = PNG_SIZES.filter(
        px => squares === 0 || px >= (squares + margin * 2) * PIXELS_PER_SQUARE
    );
    const pngSize = Math.max(size, sizes[0] ?? 0);
    const name = `qr-${slug || 'root'}`;

    const savePng = async () => {
        if (svg) download(await pngBlob(svg, pngSize), `${name}.png`);
    };
    const copyPng = async () => {
        if (!svg) return;
        // Browsers leave the clipboard out on plain http.
        if (!isSecureContext) {
            throw new Error('Copying only works over https. Download the PNG instead.');
        }
        await navigator.clipboard.write([
            new ClipboardItem({ 'image/png': pngBlob(svg, pngSize) })
        ]);
        toast.show('QR code copied');
    };
    const fail = (error: unknown) =>
        toast.show(error instanceof Error ? error.message : 'Something went wrong');

    const buttons = (
        <div className="button-row">
            <button
                type="button"
                className="button primary"
                disabled={!svg || pending}
                onClick={() => void savePng().catch(fail)}
            >
                Download PNG
            </button>
            <button
                type="button"
                className="button"
                disabled={!svg || pending}
                onClick={() =>
                    svg && download(new Blob([svg], { type: 'image/svg+xml' }), `${name}.svg`)
                }
            >
                Download SVG
            </button>
            <button
                type="button"
                className="button"
                disabled={!svg || pending}
                onClick={() => void copyPng().catch(fail)}
            >
                Copy image
            </button>
        </div>
    );

    return (
        <Dialog title={`QR code for /${slug}`} onClose={onClose} wide={handwritten}>
            <div className={`qr-layout${handwritten ? ' qr-handwritten' : ''}`}>
                <div className="qr-side">
                    <div className="qr-preview" aria-busy={pending}>
                        {preview && (
                            <img
                                src={previewUrl(preview, squares && squares + margin * 2)}
                                alt={`QR code that opens ${target}`}
                            />
                        )}
                        {handwritten && drawn?.error && !pending && (
                            <p className="error">{drawn.error}</p>
                        )}
                    </div>
                    {handwritten && (
                        <>
                            {buttons}
                            <button
                                type="button"
                                className="button"
                                onClick={() =>
                                    changeDoodle({ ...doodleOptions, seed: doodleOptions.seed + 1 })
                                }
                            >
                                Redraw
                            </button>
                            <button
                                type="button"
                                className="button"
                                disabled={!drawn?.doodle}
                                onClick={() => setShowSquares(!showSquares)}
                            >
                                {showSquares ? 'Hide squares' : 'Show squares'}
                            </button>
                        </>
                    )}
                </div>
                <div className="qr-options">
                    <p className="qr-target">
                        Opens <code>{target}</code>
                    </p>
                    <label className="field">
                        <span>Style</span>
                        <select
                            value={handwritten ? 'handwritten' : 'plain'}
                            onChange={e => setHandwritten(e.target.value === 'handwritten')}
                        >
                            <option value="plain">Plain squares</option>
                            <option value="handwritten">Handwritten words</option>
                        </select>
                    </label>
                    {handwritten && (
                        <DoodleFields
                            options={doodleOptions}
                            dropped={drawn?.doodle?.dropped ?? []}
                            lacksEmoji={drawn?.lacksEmoji ?? false}
                            size={pending ? 0 : (drawn?.doodle?.size ?? 0)}
                            onChange={changeDoodle}
                            onReset={() => changeDoodle(DEFAULT_DOODLE)}
                        />
                    )}
                    <label className="field">
                        <span>Error correction</span>
                        <select
                            value={handwritten ? doodleOptions.ecc : ecc}
                            onChange={e => {
                                const next = e.target.value as Ecc;
                                if (handwritten) changeDoodle({ ...doodleOptions, ecc: next });
                                else setEcc(next);
                            }}
                        >
                            <option value="L">Low (7%), smallest code</option>
                            <option value="M">Medium (15%)</option>
                            <option value="Q">Quartile (25%)</option>
                            <option value="H">High (30%), survives logos and damage</option>
                        </select>
                    </label>
                    <label className="field">
                        <span>PNG size</span>
                        <select value={pngSize} onChange={e => setSize(Number(e.target.value))}>
                            {sizes.map(px => (
                                <option key={px} value={px}>
                                    {px} × {px}
                                </option>
                            ))}
                        </select>
                    </label>
                    <label className="field">
                        <span>Quiet zone</span>
                        <input
                            type="range"
                            min={0}
                            max={6}
                            value={margin}
                            onChange={e => setMargin(Number(e.target.value))}
                        />
                    </label>
                    <div className="field-row">
                        <label className="field">
                            <span>Foreground</span>
                            <input type="color" value={fg} onChange={e => setFg(e.target.value)} />
                        </label>
                        <label className="field">
                            <span>Background</span>
                            <input type="color" value={bg} onChange={e => setBg(e.target.value)} />
                        </label>
                    </div>
                    {!handwritten && buttons}
                </div>
            </div>
        </Dialog>
    );
}
