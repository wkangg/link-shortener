/**
 * Click search: a small query language over every stored click property.
 *
 *   firefox                  any text field contains "firefox"
 *   "san francisco"          quoted phrase
 *   isp:comcast ip:203.0.    a field contains the value
 *   ip:=203.0.113.5          a field is exactly the value (case-insensitive)
 *   ram:>=8 battery:<20      numeric comparisons (=, >, >=, <, <=)
 *   is:bot is:datacenter     flags (also is:vpn, is:scraper, is:abusive, is:qr, is:pixel, ...)
 *   has:gpu                  the field is set
 *   query.ref:=twitter       a query parameter (`?ref=twitter`)
 *   -os:windows -is:bot      a leading `-` negates any term
 *   os:ios os:android        the same field twice: either (see `implicitRun`)
 *   os:ios || isp:rogers     either side matches
 *   os:ios && os:android     both, even on the same field
 *   (a || b) c, -(a b)       brackets group
 *
 * Other terms are AND-ed, and AND binds tighter than `||`. Mentioning `is:bot`,
 * `is:datacenter`, `is:scraper`, `is:vpn` or `is:abusive` (negated or not) takes over
 * from the default that hides or shows them.
 */

import { SEARCH_FLAGS } from '../shared/search.ts';
import { BadQueryError } from './errors.ts';

export type Param = string | number;

export interface Condition {
    sql: string;
    params: Param[];
}

/** Defaults a search can take over (see `whereClause`). */
type SearchOverride = 'bots' | 'dc' | 'abusive' | 'scrapers' | 'vpn';

/** The `is:` flag that takes over each default. */
const FLAG_OVERRIDES: Partial<Record<string, SearchOverride>> = {
    bot: 'bots',
    dc: 'dc',
    scraper: 'scrapers',
    vpn: 'vpn',
    abusive: 'abusive'
};

interface CompiledSearch {
    condition: Condition | null;
    overrides: Set<SearchOverride>;
    /** The overrides no matching click has: `-is:bot`, unless a `||` lets it in. */
    excludes: SearchOverride[];
}

/** Text fields: `name:value` matches when any of the columns contains the value. */
const TEXT_FIELDS: Record<string, readonly string[]> = {
    ip: ['c.ip'],
    isp: ['c.isp'],
    host: ['c.hostname'],
    country: ['c.country'],
    region: ['c.region'],
    city: ['c.city'],
    referrer: ['c.referrer', 'c.referrer_host'],
    page: ['c.page'],
    via: ['c.via'],
    session: ['c.session'],
    source: ['c.source'],
    os: ['c.os', 'c.os_version'],
    browser: ['c.browser'],
    device: ['c.device', 'c.device_model'],
    model: ['c.device_model'],
    ua: ['c.user_agent'],
    bot: ['c.bot_name'],
    vpn: ['c.vpn'],
    scraper: ['c.scraper'],
    lang: ['c.language'],
    tz: ['c.timezone'],
    fp: ['c.fingerprint'],
    gpu: ['c.gpu'],
    platform: ['c.platform'],
    screen: ['c.screen'],
    orientation: ['c.orientation'],
    connection: ['c.connection'],
    utm_source: ['c.utm_source'],
    utm_medium: ['c.utm_medium'],
    utm_campaign: ['c.utm_campaign'],
    utm_term: ['c.utm_term'],
    utm_content: ['c.utm_content'],
    utm: ['c.utm_source', 'c.utm_medium', 'c.utm_campaign', 'c.utm_term', 'c.utm_content'],
    query: ['c.query']
};

const NUMBER_FIELDS: Record<string, string> = {
    ram: 'c.memory',
    cores: 'c.cpu_cores',
    battery: 'c.battery',
    abuse: 'c.abuse_score',
    touch: 'c.touch_points',
    lat: 'c.latitude',
    lon: 'c.longitude',
    engaged: 'c.engaged_ms / 1000.0'
};

function lookup<T>(table: Record<string, T>, key: string): T | undefined {
    return Object.hasOwn(table, key) ? table[key] : undefined;
}

/** Other names for click search fields and flags. */
const ALIASES: Record<string, string> = {
    hostname: 'host',
    ref: 'referrer',
    useragent: 'ua',
    language: 'lang',
    timezone: 'tz',
    fingerprint: 'fp',
    memory: 'ram',
    cpu: 'cores',
    param: 'query',
    slug: 'link',
    score: 'abuse',
    datacenter: 'dc',
    scrapers: 'scraper',
    relay: 'vpn',
    reported: 'abusive',
    incognito: 'private',
    adblocker: 'adblock'
};

function resolveAlias(name: string): string {
    return lookup(ALIASES, name) ?? name;
}

/** A field name: a plain one, or `query.<key>` for one query parameter. */
const FIELD = String.raw`(?:query|param)\.[\w.~-]+|[a-z_]+`;
const UNFINISHED_RE = new RegExp(String.raw`^(?:${FIELD}):=?$`, 'i');
const MAX_PARAM_KEY = 64;

/** Every column free text is matched against. `via` is a code (script, email) and `session` a random id, not text. */
const ALL_TEXT = [...new Set(Object.values(TEXT_FIELDS).flat())].filter(
    c => c !== 'c.via' && c !== 'c.session'
);
const SLUG_LIKE = String.raw`c.link_id IN (SELECT id FROM links WHERE slug LIKE ? ESCAPE '\')`;
const SLUG_IS = 'c.link_id IN (SELECT id FROM links WHERE slug = ? COLLATE NOCASE)';

const MAX_TERMS = 32;
const MAX_LENGTH = 1000;
const MAX_DEPTH = 8;

export interface Term {
    negate: boolean;
    field: string | null;
    value: string;
    /** Text in quotes that would otherwise read as a field with no value yet (`"http:"`). */
    quoted?: true;
}

/** `-(` opens a negated group. */
interface Operator {
    op: '(' | '-(' | ')' | '||' | '&&';
}

type Token = Term | Operator;

/**
 * Operators, then terms. A bare value runs until whitespace, a bracket, `||` or `&&`;
 * quote it ("a (b)") to keep those, with `\"` and `\\` for a quote or backslash inside.
 */
const TOKEN_RE = new RegExp(
    String.raw`(\|\||&&|-?\(|\))|(-?)(?:(${FIELD}):)?(=?)(?:"((?:[^"\\]|\\[\s\S]?)*)("?)|((?:[^\s()|&]|\|(?!\|)|&(?!&))+))`,
    'gi'
);

interface SearchSpan {
    start: number;
    end: number;
}

/** Ranges of top-level terms and groups, split into `&&` runs. A top-level `||` has no such split. */
export function searchAndRuns(search: string): SearchSpan[][] | null {
    const runs: SearchSpan[][] = [];
    let terms: SearchSpan[] = [];
    let depth = 0;
    let groupStart = 0;
    for (const match of search.matchAll(TOKEN_RE)) {
        const [text, op] = match;
        const start = match.index;
        const end = start + text.length;
        if (op === '(' || op === '-(') {
            if (depth === 0) groupStart = start;
            depth++;
        } else if (depth > 0) {
            if (op === ')') {
                depth--;
                if (depth === 0) terms.push({ start: groupStart, end });
            }
        } else if (op === '||') return null;
        else if (op === '&&') {
            runs.push(terms);
            terms = [];
        } else terms.push({ start, end });
    }
    if (depth > 0) terms.push({ start: groupStart, end: search.length });
    runs.push(terms);
    return runs;
}

/**
 * Splits into terms and operators, keeping "quoted phrases" (also as `field:"a value"`)
 * together. `field:""` is an empty value; `field:"` with nothing after it yet is skipped.
 */
export function tokenize(q: string): Token[] {
    const tokens: Token[] = [];
    for (const m of q.matchAll(TOKEN_RE)) {
        const [, op, minus, field, eq, quoted, closed, bare] = m;
        if (op) {
            tokens.push({ op: op as Operator['op'] });
            continue;
        }
        if (quoted === '' && !closed) continue;
        const value = eq + (quoted?.replaceAll(/\\(["\\])/g, '$1') ?? bare ?? '');
        if (!field && value === '') continue;
        // `ip:=` is still being typed; `ip:=""` is an empty value.
        if (field && !eq && bare === '=') continue;
        // A URL ("https://…") or IPv6 address ("abcd:ef01::1") is text, not a field.
        if (field && bare !== undefined && looksLikeText(field, bare)) {
            tokens.push({ negate: minus === '-', field: null, value: `${field}:${eq}${bare}` });
            continue;
        }
        tokens.push({
            negate: minus === '-',
            // Query parameter keys keep their case: `?Ref=` isn't `?ref=`.
            field: field ? field.replace(/^[^.]*/, name => name.toLowerCase()) : null,
            value,
            ...(!field && quoted !== undefined && UNFINISHED_RE.test(value) && { quoted: true })
        });
    }
    return tokens;
}

/** `q` with a quote still open at its end closed, or dropped when nothing follows it yet. */
export function closeQuote(q: string): string {
    const last = [...q.matchAll(TOKEN_RE)].at(-1);
    const quoted = last?.[5];
    if (!last || quoted === undefined || last[6]) return q;
    if (quoted === '') return q.slice(0, last.index).trimEnd();
    // A lone backslash at the end would escape the closing quote.
    const escaping = (/\\*$/.exec(quoted)?.[0].length ?? 0) % 2 === 1;
    return `${q}${escaping ? '\\' : ''}"`;
}

type SearchNode =
    | { kind: 'term'; term: Term }
    | { kind: 'and' | 'or'; nodes: SearchNode[] }
    | { kind: 'not'; node: SearchNode };

function isOp(token: Token | undefined, op: Operator['op']): boolean {
    return token !== undefined && 'op' in token && token.op === op;
}

function joined(kind: 'and' | 'or', nodes: SearchNode[]): SearchNode | null {
    return nodes.length > 1 ? { kind, nodes } : (nodes[0] ?? null);
}

/** How a search's fields read: what `parseSearch` needs to group terms like the compiler. */
export interface SearchDialect {
    /** Other names for fields, mapped to their usual name. */
    aliases?: Record<string, string>;
    /** Numeric fields (by usual name), where `<` and `>` start a comparison. */
    ranges?: ReadonlySet<string>;
    /**
     * Known fields (by usual name), for a search that reads other `name:value` terms as
     * text rather than rejecting them: those stay AND-ed like text.
     */
    fields?: ReadonlySet<string>;
}

/**
 * What a term is OR-ed with when only spaces separate them: terms on the same known
 * field (`country:=CA country:=US`), aliases included. Null for terms that are always
 * AND-ed: free text, negations (`-os:a -os:b` excludes both), ranges on numeric fields
 * (`ram:>=4 ram:<16`), and `is:`/`has:`, whose flags are independent.
 */
function implicitKey(term: Term, { aliases = {}, ranges, fields }: SearchDialect): string | null {
    if (term.field === null || term.negate) return null;
    // `param.ref` is `query.ref`.
    const field = term.field.replace(/^param\./, 'query.');
    if (field === 'is' || field === 'has') return null;
    const name = lookup(aliases, field) ?? field;
    if (fields && !fields.has(name)) return null;
    if (ranges?.has(name) && /^[<>]/.test(term.value)) return null;
    return name;
}

/** A space-separated item, with its `implicitKey` (null for a bracketed group). */
interface RunItem {
    node: SearchNode;
    key: string | null;
}

/** Space-separated items: those with the same key OR-ed, then everything AND-ed. */
function implicitRun(items: RunItem[]): SearchNode | null {
    const groups: SearchNode[][] = [];
    const byKey = new Map<string, SearchNode[]>();
    for (const { node, key } of items) {
        const same = key === null ? undefined : byKey.get(key);
        if (same) same.push(node);
        else {
            const group = [node];
            groups.push(group);
            if (key !== null) byKey.set(key, group);
        }
    }
    return joined(
        'and',
        groups.map(group => joined('or', group)).filter(node => node !== null)
    );
}

/**
 * Parses a search into a tree, or null when it has no finished terms. Lenient while
 * typing: unfinished terms, a dangling `||` or `&&` and an unclosed `(` are ignored.
 */
export function parseSearch(q: string, dialect: SearchDialect = {}): SearchNode | null {
    if (q.length > MAX_LENGTH) throw new BadQueryError('Search is too long');
    const tokens = tokenize(q);
    if (tokens.filter(t => !('op' in t)).length > MAX_TERMS)
        throw new BadQueryError(`Search has too many terms (max ${MAX_TERMS})`);
    let i = 0;

    // Space-separated runs, AND-ed by `&&` into chains, the chains OR-ed by `||`;
    // stops before a `)`.
    const group = (depth: number): SearchNode | null => {
        if (depth > MAX_DEPTH) throw new BadQueryError('Search has too many nested brackets');
        const either: SearchNode[] = [];
        let chain: SearchNode[] = [];
        let run: RunItem[] = [];
        const endRun = () => {
            const node = implicitRun(run);
            if (node) chain.push(node);
            run = [];
        };
        const endChain = () => {
            endRun();
            const node = joined('and', chain);
            if (node) either.push(node);
            chain = [];
        };
        for (let token = tokens[i]; token && !isOp(token, ')'); token = tokens[i]) {
            i++;
            if (!('op' in token)) {
                if (!isUnfinished(token)) {
                    run.push({
                        node: { kind: 'term', term: token },
                        key: implicitKey(token, dialect)
                    });
                }
            } else if (token.op === '&&') endRun();
            else if (token.op === '||') endChain();
            else if (token.op === '(' || token.op === '-(') {
                const inner = group(depth + 1);
                if (isOp(tokens[i], ')')) i++;
                const node: SearchNode | null =
                    inner && token.op === '-(' ? { kind: 'not', node: inner } : inner;
                if (node) run.push({ node, key: null });
            }
        }
        endChain();
        return joined('or', either);
    };

    const tree = group(0);
    if (i < tokens.length) throw new BadQueryError('Search has a ) without a (');
    return tree;
}

/** A value as typed: quoted (quotes and backslashes escaped) when a bare value couldn't hold it. */
export function quoteValue(value: string): string {
    return value === '' || /[\s"()|&]/.test(value)
        ? `"${value.replaceAll(/["\\]/g, String.raw`\$&`)}"`
        : value;
}

/** A term as it would be typed. */
function termText({ field, value }: Term): string {
    const eq = value.startsWith('=') ? '=' : '';
    const text = `${field ? `${field}:` : ''}${eq}${quoteValue(value.slice(eq.length))}`;
    if (field) return text;
    // Text that would read as something else without its quotes keeps them ("os:ios", "-a").
    const [term] = tokenize(text);
    const same = term && !('op' in term) && !term.negate && term.value === value;
    return same && term.field === null && !isUnfinished(term) ? text : `"${text}"`;
}

/**
 * How a parsed search reads, with AND, OR and NOT spelled out and every group
 * bracketed: `country:=CA country:=US is:qr` is `(country:=CA OR country:=US) AND is:qr`.
 */
export function describeSearch(node: SearchNode, nested = false): string {
    if (node.kind === 'term')
        return node.term.negate ? `NOT ${termText(node.term)}` : termText(node.term);
    if (node.kind === 'not') return `NOT ${describeSearch(node.node, true)}`;
    const text = node.nodes
        .map(n => describeSearch(n, true))
        .join(node.kind === 'and' ? ' AND ' : ' OR ');
    return nested ? `(${text})` : text;
}

/** How the click search's fields read. */
export const CLICK_DIALECT: SearchDialect = {
    aliases: ALIASES,
    ranges: new Set(Object.keys(NUMBER_FIELDS))
};

/** NOT over NULL is NULL, so a negation keeps rows where the field is missing. */
function not(c: Condition): Condition {
    return { sql: `NOT COALESCE(${c.sql}, 0)`, params: c.params };
}

/** One SQL condition for a parsed search, compiling each term with `compileTerm`. */
export function compileTree(node: SearchNode, compileTerm: (term: Term) => Condition): Condition {
    if (node.kind === 'term') {
        const c = compileTerm(node.term);
        return node.term.negate ? not(c) : c;
    }
    if (node.kind === 'not') return not(compileTree(node.node, compileTerm));
    const parts = node.nodes.map(n => compileTree(n, compileTerm));
    return {
        sql: `(${parts.map(p => p.sql).join(node.kind === 'and' ? ' AND ' : ' OR ')})`,
        params: parts.flatMap(p => p.params)
    };
}

function looksLikeText(field: string, value: string): boolean {
    return value.startsWith('//') || (/^[\da-f]{1,4}$/i.test(field) && /^[\da-f:.]*$/i.test(value));
}

/** `%value%` for LIKE … ESCAPE '\', with the value's own wildcards made literal. */
export function likePattern(value: string): string {
    return `%${value.replaceAll(/[\\%_]/g, ch => `\\${ch}`)}%`;
}

function containsAny(columns: readonly string[], value: string): Condition {
    const pattern = likePattern(value);
    return {
        sql: `(${columns.map(c => `${c} LIKE ? ESCAPE '\\'`).join(' OR ')})`,
        params: columns.map(() => pattern)
    };
}

/** `=value`: the column is exactly the value, ignoring case. */
function equalsAny(columns: readonly string[], value: string): Condition {
    return {
        sql: `(${columns.map(c => `${c} = ? COLLATE NOCASE`).join(' OR ')})`,
        params: columns.map(() => value)
    };
}

function present(column: string): string {
    return `(${column} IS NOT NULL AND ${column} != '')`;
}

const COMPARE_RE = /^(>=|<=|>|<|=)?(-?\d+(?:\.\d+)?)$/;

function numberCondition(name: string, column: string, value: string): Condition {
    const m = COMPARE_RE.exec(value);
    if (!m) throw new BadQueryError(`${name}: expects a number, e.g. ${name}:>=8`);
    return { sql: `${column} ${m[1] ?? '='} ?`, params: [Number(m[2])] };
}

function flagCondition(
    name: string,
    abuseMinScore: number,
    overrides: Set<SearchOverride>
): Condition {
    const override = lookup(FLAG_OVERRIDES, name);
    if (override) overrides.add(override);
    switch (name) {
        case 'bot':
            return { sql: 'c.is_bot = 1', params: [] };
        case 'dc':
            // A VPN exit on a hosting network is a person on a VPN, as in `hiddenByDefault`.
            return { sql: 'c.is_datacenter = 1 AND c.vpn IS NULL', params: [] };
        case 'scraper':
            return { sql: 'c.scraper IS NOT NULL', params: [] };
        case 'vpn':
            return { sql: 'c.vpn IS NOT NULL', params: [] };
        case 'abusive':
            return { sql: 'c.abuse_score >= ?', params: [abuseMinScore] };
        case 'private':
            return { sql: 'c.incognito = 1', params: [] };
        case 'adblock':
            return { sql: 'c.ad_blocker = 1', params: [] };
        case 'partial':
            return { sql: 'c.partial = 1', params: [] };
        case 'charging':
            return { sql: 'c.charging = 1', params: [] };
        case 'qr':
            return { sql: 'c.via_qr = 1', params: [] };
        case 'touch':
            return { sql: 'c.touch_points > 0', params: [] };
        case 'link':
        case 'pixel':
            return { sql: 'c.link_id IN (SELECT id FROM links WHERE kind = ?)', params: [name] };
        case 'mobile':
        case 'desktop':
        case 'tablet':
            return { sql: 'c.device = ?', params: [name] };
        default:
            throw new BadQueryError(
                `Unknown flag is:${name}. Try ${SEARCH_FLAGS.map(f => f.name).join(', ')}`
            );
    }
}

/** `query.<key>:value`: a value of the click's `?key=` contains the value, or is it with `=`. */
function paramCondition(key: string, value: string): Condition {
    if (key.length > MAX_PARAM_KEY) throw new BadQueryError('Query parameter name is too long');
    const path = `$."${key}"`;
    const [matches, operand] = value.startsWith('=')
        ? ['p.value = ? COLLATE NOCASE', value.slice(1)]
        : [String.raw`p.value LIKE ? ESCAPE '\'`, likePattern(value)];
    // One row for a single value, or one for each when the key was repeated.
    return {
        sql: `EXISTS (SELECT 1 FROM json_each(c.query, ?) p WHERE ${matches})`,
        params: [path, operand]
    };
}

/**
 * `event:name`: every page view of the sessions where it happened, so a search for
 * `event:checkout_started -event:checkout_completed` shows whole visits. A view that never
 * reported a session is a visit of its own. `matches` tests `e.name`.
 */
function eventCondition(matches: string, params: Param[]): Condition {
    return {
        // CROSS JOIN: from the visit's few views to their events, never the other way around,
        // which would read every such event ever stored for each row.
        sql: `(EXISTS (SELECT 1 FROM events e WHERE e.click_id = c.id AND ${matches})
               OR EXISTS (SELECT 1 FROM clicks s CROSS JOIN events e ON e.click_id = s.id
                          WHERE s.link_id = c.link_id AND s.session = c.session AND ${matches}))`,
        params: [...params, ...params]
    };
}

function termCondition(
    term: Term,
    abuseMinScore: number,
    overrides: Set<SearchOverride>
): Condition {
    if (term.field === null) {
        // Every text column, plus the link's slug.
        const text = containsAny(ALL_TEXT, term.value);
        return {
            sql: `(${text.sql} OR ${SLUG_LIKE})`,
            params: [...text.params, likePattern(term.value)]
        };
    }
    const dot = term.field.indexOf('.');
    if (dot !== -1) return paramCondition(term.field.slice(dot + 1), term.value);
    const name = resolveAlias(term.field);
    const value = resolveAlias(term.value.toLowerCase());

    if (name === 'is') return flagCondition(value, abuseMinScore, overrides);
    if (name === 'has' && value === 'event') return eventCondition('1', []);
    if (name === 'has') {
        const number = lookup(NUMBER_FIELDS, value);
        const columns = lookup(TEXT_FIELDS, value) ?? (number && [number]);
        if (!columns) throw new BadQueryError(`Unknown field has:${term.value}`);
        return { sql: `(${columns.map(c => present(c)).join(' OR ')})`, params: [] };
    }
    const exact = term.value.startsWith('=') ? term.value.slice(1) : null;
    if (name === 'link') {
        // The root link's slug is empty; it's shown as "/".
        if (exact !== null) return { sql: SLUG_IS, params: [exact === '/' ? '' : exact] };
        return { sql: SLUG_LIKE, params: [likePattern(term.value)] };
    }
    if (name === 'event') {
        return exact === null
            ? eventCondition(String.raw`e.name LIKE ? ESCAPE '\'`, [likePattern(term.value)])
            : eventCondition('e.name = ?', [exact.toLowerCase()]);
    }
    // Always exact: `via:script` shouldn't also match noscript.
    if (name === 'via') return equalsAny(['c.via'], exact ?? term.value);
    const text = lookup(TEXT_FIELDS, name);
    if (text) return exact === null ? containsAny(text, term.value) : equalsAny(text, exact);
    const number = lookup(NUMBER_FIELDS, name);
    if (number) return numberCondition(name, number, term.value);
    throw new BadQueryError(`Unknown search field: ${term.field}`);
}

/**
 * A field with nothing after it yet (`ip:`, `ip:=`), so results filter as you type.
 * The tokenizer reads `ip:` as text, and skips `ip:=` and `ip:"`; `ip:=""` is an empty value.
 */
function isUnfinished(term: Term): boolean {
    return term.field === null && !term.quoted && UNFINISHED_RE.test(term.value);
}

/** Compiles a search into one SQL condition over `clicks c`. */
export function compileSearch(q: string, abuseMinScore: number): CompiledSearch {
    const overrides = new Set<SearchOverride>();
    const tree = parseSearch(q, CLICK_DIALECT);
    const condition =
        tree && compileTree(tree, term => termCondition(term, abuseMinScore, overrides));
    const excludes = tree ? [...overrides].filter(flag => rulesOut(tree, flag)) : [];
    return { condition, overrides, excludes };
}

/**
 * A webhook filter as saved. Throws a
 * BadQueryError for one the search can't run, or with a field still waiting for its
 * value (`region:`), which the live search skips but a saved filter would send everything for.
 */
export function savedFilter(q: string): string {
    for (const m of q.matchAll(TOKEN_RE)) {
        // The tokenizer drops `field:"` and lets an open quote run to the end.
        if (m[5] !== undefined && !m[6]) throw new BadQueryError('Close the quote: "…"');
        // `region:=` with nothing after it (`region:=""` is an empty value).
        if (m[3] && m[5] === undefined && `${m[4]}${m[7] ?? ''}` === '=') {
            throw new BadQueryError(`${m[3]}:= needs a value, e.g. ${m[3]}:=ontario`);
        }
    }
    const unfinished = tokenize(q).find(t => !('op' in t) && isUnfinished(t));
    if (unfinished && !('op' in unfinished)) {
        throw new BadQueryError(`${unfinished.value} needs a value, e.g. region:ontario`);
    }
    // A click is checked seconds after the page opened, before the visitor has done much.
    const tooEarly = tokenize(q).some(
        t =>
            !('op' in t) &&
            ['event', 'engaged'].includes(
                t.field === 'has' ? t.value.toLowerCase() : (t.field ?? '')
            )
    );
    if (tooEarly) throw new BadQueryError('Webhooks can’t filter by event or engaged time');
    // Blank is saved as null by the schema; `||` or `-(` alone would send every click.
    if (!compileSearch(q, 0).condition)
        throw new BadQueryError('The filter has nothing to search for');
    return q;
}

/** Whether every click a filter matches is a person: `-is:bot` is AND-ed with the rest, or every `||` branch has it. */
export function filterExcludesBots(q: string): boolean {
    const tree = parseSearch(q, CLICK_DIALECT);
    return tree !== null && rulesOut(tree, 'bots');
}

/** Whether nothing the search matches is `flag` traffic. `negated`: inside a `-(…)`. */
function rulesOut(node: SearchNode, flag: SearchOverride, negated = false): boolean {
    if (node.kind === 'not') return rulesOut(node.node, flag, !negated);
    if (node.kind === 'term') {
        const { field, value, negate } = node.term;
        const name = value.toLowerCase();
        return (
            negate !== negated &&
            field === 'is' &&
            lookup(FLAG_OVERRIDES, resolveAlias(name)) === flag
        );
    }
    // Negating an `&&` makes it an `||` of the negated parts, and the other way around.
    return (node.kind === 'and') === negated
        ? node.nodes.every(n => rulesOut(n, flag, negated))
        : node.nodes.some(n => rulesOut(n, flag, negated));
}

/** Fields whose suggestions come from a different column than the first one they search. */
const SUGGEST_COLUMNS: Record<string, string> = {
    link: 'l.slug',
    referrer: 'c.referrer_host'
};

/**
 * The column to suggest values for `field:` from (`l` is the joined link), or null when
 * the field has no single column (`utm`) or isn't a field.
 */
export function suggestColumn(field: string): string | null {
    const name = resolveAlias(field);
    if (name === 'utm') return null;
    return (
        lookup(SUGGEST_COLUMNS, name) ??
        lookup(TEXT_FIELDS, name)?.[0] ??
        lookup(NUMBER_FIELDS, name) ??
        null
    );
}
