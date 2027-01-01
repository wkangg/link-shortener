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
    SuggestResponse,
    SummaryResponse,
    TimeseriesResponse,
    TopResponse,
    WebhookEndpoint,
    WebhookEndpointCreated,
    WebhookEventRow,
    WebhookSecretResponse
} from '../../shared/types.ts';
import type {
    CreateLinkBody,
    CreateWebhookInput,
    UpdateLinkInput,
    UpdateWebhookInput
} from '../schemas.ts';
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

export const errorMessage = (error: unknown) =>
    error instanceof Error ? error.message : String(error);

async function request<T>(
    method: string,
    path: string,
    body?: unknown,
    { signal, updatedAt }: { signal?: AbortSignal; updatedAt?: number } = {}
): Promise<T> {
    // A write may change data pages kept to show on return (useApi), even if it fails. Forget
    // it before (for loads already on their way) and after (for loads sent meanwhile).
    const write = method !== 'GET';
    if (write) forgetKept();
    const res = await fetch(path, {
        method,
        headers: {
            ...(body !== undefined && { 'Content-Type': 'application/json' }),
            ...(updatedAt !== undefined && { 'If-Match': `"${updatedAt}"` })
        },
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
    request<T>('GET', path, undefined, { signal });

// A label alone is safe to reapply if it hasn't changed. Never automatically retry
// changes to destinations, tracking, or what a webhook shares and with whom.
async function edit<T extends Link | WebhookEndpoint>(
    path: string,
    original: T,
    input: UpdateLinkInput | UpdateWebhookInput,
    label: keyof T & ('title' | 'description')
): Promise<T> {
    const patch = (updatedAt: number) => request<T>('PATCH', path, input, { updatedAt });
    try {
        return await patch(original.updatedAt);
    } catch (error) {
        if (
            !(error instanceof ApiRequestError) ||
            error.status !== 412 ||
            Object.keys(input).length !== 1 ||
            !Object.hasOwn(input, label)
        ) {
            throw error;
        }
        const latest = await getJson<T>(path);
        if (latest[label] !== original[label]) throw error;
        return patch(latest.updatedAt);
    }
}

let statsPending = 0;

export const statsLoading = () => statsPending > 0;

function getStats<T>(path: string, signal?: AbortSignal): Promise<T> {
    statsPending++;
    return getJson<T>(path, signal).finally(() => {
        statsPending--;
    });
}

export const api = {
    behavior: (params: URLSearchParams, signal?: AbortSignal) =>
        getStats<BehaviorResponse>(`/api/stats/behavior?${params}`, signal),
    funnel: (params: URLSearchParams, signal?: AbortSignal) =>
        getStats<FunnelResponse>(`/api/stats/funnel?${params}`, signal),
    config: () => getJson<ConfigResponse>('/api/config'),
    about: () => getJson<AboutResponse>('/api/about'),
    linkSuggestions: (params: URLSearchParams) =>
        getJson<{ links: LinkSuggestion[] }>(`/api/link-suggestions?${params}`),
    links: (params: URLSearchParams, signal?: AbortSignal) =>
        getJson<LinkListResponse>(`/api/links?${params}`, signal),
    link: (id: number) => getJson<Link>(`/api/links/${id}`),
    linkBySlug: (kind: LinkKind, slug: string, signal?: AbortSignal) =>
        getJson<Link>(`/api/links/by-slug?${new URLSearchParams({ kind, slug })}`, signal),
    tags: (kind: LinkKind, archived?: boolean) => {
        const params = new URLSearchParams({ kind });
        if (archived !== undefined) params.set('archived', archived ? '1' : '0');
        return getJson<{ tag: string; count: number }[]>(`/api/tags?${params}`);
    },
    createLink: (input: CreateLinkBody) => request<Link>('POST', '/api/links', input),
    updateLink: (link: Link, input: UpdateLinkInput) =>
        edit(`/api/links/${link.id}`, link, input, 'title'),
    deleteLink: (id: number) => request<undefined>('DELETE', `/api/links/${id}`),
    summary: (params: URLSearchParams, signal?: AbortSignal) =>
        getStats<SummaryResponse>(`/api/stats/summary?${params}`, signal),
    timeseries: (params: URLSearchParams, signal?: AbortSignal) =>
        getStats<TimeseriesResponse>(`/api/stats/timeseries?${params}`, signal),
    top: (params: URLSearchParams, signal?: AbortSignal) =>
        getStats<TopResponse>(`/api/stats/top?${params}`, signal),
    suggest: (params: URLSearchParams) => getJson<SuggestResponse>(`/api/stats/suggest?${params}`),
    clicks: (params: URLSearchParams, signal?: AbortSignal) =>
        getStats<ClickHistoryResponse>(`/api/stats/clicks?${params}`, signal),
    webhooks: () => getJson<WebhookEndpoint[]>('/api/webhooks'),
    createWebhook: (input: CreateWebhookInput) =>
        request<WebhookEndpointCreated>('POST', '/api/webhooks', input),
    updateWebhook: (endpoint: WebhookEndpoint, input: UpdateWebhookInput) =>
        edit(`/api/webhooks/${endpoint.id}`, endpoint, input, 'description'),
    deleteWebhook: (id: number) => request<undefined>('DELETE', `/api/webhooks/${id}`),
    setWebhookLink: (endpoint: WebhookEndpoint, linkId: number, on: boolean) =>
        request<WebhookEndpoint>(
            on ? 'PUT' : 'DELETE',
            `/api/webhooks/${endpoint.id}/links/${linkId}`,
            undefined,
            { updatedAt: endpoint.updatedAt }
        ),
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
