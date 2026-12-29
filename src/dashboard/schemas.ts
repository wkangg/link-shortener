import { z } from 'zod/v4';

import { EVENT_NAME_RE } from '../shared/events.ts';
import { ROOT_SLUG, ROOT_SLUG_INPUT, SLUG_RE } from '../shared/slug.ts';

const tag = z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[\w-]{1,32}$/, 'Tags are 1-32 letters, digits, `-` or `_`');

const MAX_URL = 2048;
const TOO_LONG = `URLs can have up to ${MAX_URL} characters`;

export function linkSchemas(shortHost: string) {
    const url = z
        .url({ protocol: /^https?$/, error: 'Enter a full http(s) URL' })
        .max(MAX_URL, TOO_LONG)
        .refine(
            value =>
                !URL.canParse(value) || new URL(value).hostname.replace(/\.$/, '') !== shortHost,
            {
                error: 'A short link cannot point at the short domain itself'
            }
        )
        .transform(value => (/[^ -~]/.test(value) ? new URL(value).href : value))
        .pipe(z.string().max(MAX_URL, TOO_LONG));

    const fields = {
        url,
        slug: z
            .string()
            .trim()
            .regex(SLUG_RE, 'Slugs are 1-64 letters, digits, `-` or `_`, or `/` for the root link'),
        title: z.string().trim().max(200).nullable(),
        redirectType: z.union([z.literal(301), z.literal(302), z.literal(307), z.literal(308)]),
        expiresAt: z.number().int().positive().max(8_640_000_000_000_000).nullable(),
        archived: z.boolean(),
        trackDevice: z.boolean(),
        trackMode: z.enum(['speed', 'complete']),
        blankPage: z.boolean(),
        emailImage: z.boolean(),
        tags: z
            .array(tag)
            .max(20)
            .transform(tags => [...new Set(tags)])
    };

    // A union says only "Invalid input"; say what's wrong with the URL instead.
    const urlOrEmpty = z.union([z.literal(''), fields.url], {
        error: issue =>
            issue.code === 'invalid_union' ? issue.errors.at(-1)?.[0]?.message : undefined
    });

    // `/` means the root link (stored as an empty slug).
    const root = z.literal(ROOT_SLUG_INPUT).transform(() => ROOT_SLUG);

    return {
        create: z
            .strictObject({
                // A pixel is a script tag (and email image) instead of a redirect.
                kind: z.enum(['link', 'pixel']).optional(),
                // A short link's destination. A pixel has none; its title is its label.
                url: urlOrEmpty.optional(),
                // Empty or missing: a random slug.
                slug: root
                    .or(fields.slug)
                    .or(z.literal('').transform(() => null))
                    .optional(),
                title: fields.title.optional(),
                redirectType: fields.redirectType.optional(),
                expiresAt: fields.expiresAt.optional(),
                trackDevice: fields.trackDevice.optional(),
                trackMode: fields.trackMode.optional(),
                blankPage: fields.blankPage.optional(),
                emailImage: fields.emailImage.optional(),
                tags: fields.tags.optional()
            })
            .superRefine((input, ctx) => {
                if (input.kind !== 'pixel') {
                    if (!input.url) {
                        ctx.addIssue({
                            code: 'custom',
                            path: ['url'],
                            message: 'Enter a full http(s) URL'
                        });
                    }
                    return;
                }
                if (!input.title) {
                    ctx.addIssue({
                        code: 'custom',
                        path: ['title'],
                        message: 'Give the pixel a label'
                    });
                }
                if (input.url) {
                    ctx.addIssue({
                        code: 'custom',
                        path: ['url'],
                        message: 'A pixel has a label, not an address'
                    });
                }
            }),
        update: z.strictObject({
            url: urlOrEmpty.optional(),
            slug: root.or(fields.slug).optional(),
            title: fields.title.optional(),
            redirectType: fields.redirectType.optional(),
            expiresAt: fields.expiresAt.optional(),
            archived: fields.archived.optional(),
            trackDevice: fields.trackDevice.optional(),
            trackMode: fields.trackMode.optional(),
            blankPage: fields.blankPage.optional(),
            emailImage: fields.emailImage.optional(),
            tags: fields.tags.optional()
        })
    };
}

export type LinkSchemas = ReturnType<typeof linkSchemas>;
export type CreateLinkInput = z.infer<LinkSchemas['create']>;
export type UpdateLinkInput = z.infer<LinkSchemas['update']>;

const webhookFields = {
    url: z.string().trim().min(1, 'Enter a URL').max(2048),
    kind: z.enum(['standard', 'discord']),
    description: z.string().trim().max(200).nullable(),
    enabled: z.boolean(),
    clicks: z.boolean(),
    siteEvents: z
        .array(
            z
                .string()
                .trim()
                .regex(EVENT_NAME_RE, 'Event names are lowercase letters, digits and _')
        )
        .max(50)
        .transform(names => [...new Set(names)]),
    allLinks: z.boolean(),
    links: z
        .array(z.number().int().positive())
        .max(1000)
        .transform(ids => [...new Set(ids)]),
    tags: z
        .array(tag)
        .max(20)
        .transform(tags => [...new Set(tags)]),
    includeIp: z.boolean(),
    // A click search; blank sends every click.
    filter: z
        .string()
        .trim()
        .max(1000)
        .nullable()
        .transform(q => q || null)
};

export const webhookSchemas = {
    create: z.strictObject({
        url: webhookFields.url,
        // Missing: Discord when the URL is a Discord webhook, else standard.
        kind: webhookFields.kind.optional(),
        description: webhookFields.description.optional(),
        enabled: webhookFields.enabled.optional(),
        // Missing: clicks only.
        clicks: webhookFields.clicks.optional(),
        siteEvents: webhookFields.siteEvents.optional(),
        // Missing: every link, unless links or tags are given.
        allLinks: webhookFields.allLinks.optional(),
        links: webhookFields.links.optional(),
        tags: webhookFields.tags.optional(),
        includeIp: webhookFields.includeIp.optional(),
        // Missing: leave out what the dashboard hides by default; null for every click.
        filter: webhookFields.filter.optional()
    }),
    update: z.strictObject({
        url: webhookFields.url.optional(),
        description: webhookFields.description.optional(),
        enabled: webhookFields.enabled.optional(),
        clicks: webhookFields.clicks.optional(),
        siteEvents: webhookFields.siteEvents.optional(),
        allLinks: webhookFields.allLinks.optional(),
        links: webhookFields.links.optional(),
        tags: webhookFields.tags.optional(),
        includeIp: webhookFields.includeIp.optional(),
        filter: webhookFields.filter.optional()
    })
};

export type CreateWebhookInput = z.infer<typeof webhookSchemas.create>;
export type UpdateWebhookInput = z.infer<typeof webhookSchemas.update>;
