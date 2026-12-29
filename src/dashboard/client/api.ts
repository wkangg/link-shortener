import type {
    AboutResponse,
    ApiError,
    BehaviorResponse,
    ClickHistoryResponse,
    ConfigResponse,
    FunnelResponse,
    Link,
    LinkKind,
    LinkListResponse,
    LinkSuggestion,
    RedirectType,
    SuggestResponse,
    SummaryResponse,
    TimeseriesResponse,
    TopResponse,
    TrackMode,
    WebhookEndpoint,
    WebhookEndpointCreated,
    WebhookEventRow,
    WebhookKind,
    WebhookSecretResponse
} from '../../shared/types.ts';
import { forgetKept } from './useApi.ts';

export class ApiRequestError extends Error {
    readonly status: number;
    readonly issues: ApiError['issues'];

    constructor(status: number, body: ApiError) {
        super(body.error);
        this.name = 'ApiRequestError';
        this.status = status;
        this.issues = body.issues;
    }
}

/** What to show for something caught. */
export const errorMessage = (error: unknown) =>
    error instanceof Error ? error.message : String(error);

async function request<T>(
    method: string,
    path: string,
    body?: unknown,
    signal?: AbortSignal
): Promise<T> {
    // A write may change data pages kept to show on return (useApi), even if it fails. Forget
    // it before (for loads already on their way) and after (for loads sent meanwhile).
    const write = method !== 'GET';
    if (write) forgetKept();
    const res = await fetch(path, {
        method,
        headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal
    }).finally(() => {
        if (write) forgetKept();
    });
    if (res.status === 204) return undefined as T;
    const data: unknown = await res.json().catch(() => null);
    // Something in front of the API can answer for it: a proxy's error, or a sign-in page
    // with status 200. Neither is a success, or has the API's own error message.
    if (!res.ok || data === null) {
        const body = data as Partial<ApiError> | null;
        throw new ApiRequestError(res.status, {
            ...body,
            error: body?.error || `Unexpected answer from the server (${res.status})`
        });
    }
    return data as T;
}

const getJson = <T>(path: string, signal?: AbortSignal) =>
    request<T>('GET', path, undefined, signal);

/** Requests for a refresh's panels still waiting for the server. */
let statsPending = 0;

/** Whether a stats request is still on its way, so Analytics doesn't pile a refresh on it. */
export const statsLoading = () => statsPending > 0;

function getStats<T>(path: string, signal?: AbortSignal): Promise<T> {
    statsPending++;
    return getJson<T>(path, signal).finally(() => {
        statsPending--;
    });
}

interface LinkInput {
    kind?: LinkKind;
    /** Required for a short link; a pixel has none. */
    url?: string;
    slug?: string;
    title?: string | null;
    redirectType?: RedirectType;
    expiresAt?: number | null;
    tags?: string[];
    archived?: boolean;
    trackDevice?: boolean;
    trackMode?: TrackMode;
    blankPage?: boolean;
    emailImage?: boolean;
}

interface WebhookInput {
    url: string;
    kind?: WebhookKind;
    description?: string | null;
    enabled?: boolean;
    /** Send clicks and page views. */
    clicks?: boolean;
    /** Names of the site events to send. */
    siteEvents?: string[];
    allLinks?: boolean;
    /** Link ids. */
    links?: number[];
    tags?: string[];
    includeIp?: boolean;
    /** A click search; null sends every click. */
    filter?: string | null;
}

export const api = {
    behavior: (params: URLSearchParams, signal?: AbortSignal) =>
        getStats<BehaviorResponse>(`/api/stats/behavior?${params}`, signal),
    /** `params` with a `step` for each event, in order. */
    funnel: (params: URLSearchParams, signal?: AbortSignal) =>
        getStats<FunnelResponse>(`/api/stats/funnel?${params}`, signal),
    config: () => getJson<ConfigResponse>('/api/config'),
    about: () => getJson<AboutResponse>('/api/about'),
    linkSuggestions: (params: URLSearchParams) =>
        getJson<{ links: LinkSuggestion[] }>(`/api/link-suggestions?${params}`),
    links: (params: URLSearchParams, signal?: AbortSignal) =>
        getJson<LinkListResponse>(`/api/links?${params}`, signal),
    linkBySlug: (kind: LinkKind, slug: string, signal?: AbortSignal) =>
        getJson<Link>(`/api/links/by-slug?${new URLSearchParams({ kind, slug })}`, signal),
    /** Tags of one kind of link: archived ones, the others, or both when left out. */
    tags: (kind: LinkKind, archived?: boolean) => {
        const params = new URLSearchParams({ kind });
        if (archived !== undefined) params.set('archived', archived ? '1' : '0');
        return getJson<{ tag: string; count: number }[]>(`/api/tags?${params}`);
    },
    createLink: (input: LinkInput) => request<Link>('POST', '/api/links', input),
    updateLink: (id: number, input: Partial<LinkInput>) =>
        request<Link>('PATCH', `/api/links/${id}`, input),
    deleteLink: (id: number) => request<undefined>('DELETE', `/api/links/${id}`),
    summary: (params: URLSearchParams, signal?: AbortSignal) =>
        getStats<SummaryResponse>(`/api/stats/summary?${params}`, signal),
    timeseries: (params: URLSearchParams, signal?: AbortSignal) =>
        getStats<TimeseriesResponse>(`/api/stats/timeseries?${params}`, signal),
    top: (params: URLSearchParams, signal?: AbortSignal) =>
        getStats<TopResponse>(`/api/stats/top?${params}`, signal),
    suggest: (params: URLSearchParams, signal?: AbortSignal) =>
        getJson<SuggestResponse>(`/api/stats/suggest?${params}`, signal),
    clicks: (params: URLSearchParams, signal?: AbortSignal) =>
        getStats<ClickHistoryResponse>(`/api/stats/clicks?${params}`, signal),
    webhooks: () => getJson<WebhookEndpoint[]>('/api/webhooks'),
    createWebhook: (input: WebhookInput) =>
        request<WebhookEndpointCreated>('POST', '/api/webhooks', input),
    updateWebhook: (id: number, input: Partial<Omit<WebhookInput, 'kind'>>) =>
        request<WebhookEndpoint>('PATCH', `/api/webhooks/${id}`, input),
    deleteWebhook: (id: number) => request<undefined>('DELETE', `/api/webhooks/${id}`),
    setWebhookLink: (id: number, linkId: number, on: boolean) =>
        request<WebhookEndpoint>(on ? 'PUT' : 'DELETE', `/api/webhooks/${id}/links/${linkId}`),
    rotateWebhookSecret: (id: number) =>
        request<WebhookSecretResponse>('POST', `/api/webhooks/${id}/secret`),
    testWebhook: (id: number) => request<WebhookEventRow>('POST', `/api/webhooks/${id}/test`),
    webhookEvents: (id: number) => getJson<WebhookEventRow[]>(`/api/webhooks/${id}/events`),
    retryWebhookEvent: (id: number) =>
        request<WebhookEventRow>('POST', `/api/webhook-events/${id}/retry`)
};

/**
 * The browser's time zone for day boundaries: its name, so days follow daylight
 * saving across a range, and today's offset for servers that don't know the name.
 */
export const localTime = () => ({
    tz: String(-new Date().getTimezoneOffset()),
    zone: Intl.DateTimeFormat().resolvedOptions().timeZone
});
