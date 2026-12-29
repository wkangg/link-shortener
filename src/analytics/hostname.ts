import { Resolver } from 'node:dns/promises';
import { isIP } from 'node:net';

import { isPrivateIp } from '../shared/ip.ts';
import type { ReverseDns } from './clicks.ts';
import { parseAddress } from './vpn.ts';

/** A valid IP address outside the loopback, private, link-local and CGNAT ranges. */
export function isPublicIp(ip: string): boolean {
    return isIP(ip) !== 0 && !isPrivateIp(ip);
}

/** The name an IP's hostname is looked up under, e.g. 4.3.2.1.in-addr.arpa for 1.2.3.4. */
export function ptrName(ip: string): string | null {
    const address = parseAddress(ip);
    if (address === null) return null;
    if (typeof address === 'bigint') {
        const digits = address.toString(16).padStart(32, '0');
        return `${[...digits].toReversed().join('.')}.ip6.arpa`;
    }
    const bytes = [address, address >>> 8, address >>> 16, address >>> 24].map(n => n & 255);
    return `${bytes.join('.')}.in-addr.arpa`;
}

/**
 * PTR lookups with a short timeout, one try. Private addresses are skipped. Null when the IP
 * has no hostname; rejects when the lookup failed, so a later click can try again.
 */
export function createReverseDns(timeoutMs = 2000): ReverseDns {
    const resolver = new Resolver({ timeout: timeoutMs, tries: 1 });
    return async ip => {
        if (!isPublicIp(ip)) return null;
        const name = ptrName(ip);
        if (!name) return null;
        try {
            // Not reverse(), which in Bun reports timeouts as ENOTFOUND too.
            const names = await resolver.resolvePtr(name);
            return names[0]?.slice(0, 253) ?? null;
        } catch (error) {
            const { code } = error as NodeJS.ErrnoException;
            if (code === 'ENOTFOUND' || code === 'ENODATA') return null;
            throw error;
        }
    };
}
