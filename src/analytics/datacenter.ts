import type { Database } from 'bun:sqlite';

// A hostname heuristic, not an ASN database: it only lists clear, well-known providers, so it
// errs toward leaving real visitors visible.

const DATACENTER_SUFFIXES = [
    'amazonaws.com',
    'googleusercontent.com',
    '1e100.net', // Google
    'cloudapp.net', // Azure
    'cloudapp.azure.com',
    'azurewebsites.net',
    'digitalocean.com',
    'linodeusercontent.com',
    'linode.com',
    'vultr.com',
    'vultrusercontent.com',
    'choopa.net', // Vultr / Constant
    'constant.com',
    'ovh.net',
    'ovh.ca',
    'ovh.us',
    'ovhcloud.com',
    'hetzner.com',
    'your-server.de',
    'scaleway.com', // Scaleway / Online
    'online.net',
    'contabo.net',
    'contabo.host',
    'contaboserver.net',
    'leaseweb.com',
    'leaseweb.net',
    'hostwinds.com',
    'oraclecloud.com',
    'oracle.com',
    'softlayer.com', // IBM Cloud
    'ibm.com',
    'rackspace.com',
    'upcloud.com',
    'kamatera.com',
    'quadranet.com',
    'm247.com', // M247 (often behind VPNs)
    'datacamp.co.uk',
    'servers.com',
    'hostinger.com',
    'bacloud.info',
    'bacloud.com',
    'tzulo.com', // tzulo (often behind VPNs)
    'cloudflare.com' // Cloudflare egress (WARP / proxies)
] as const;

const SUFFIX_RE = new RegExp(
    `(?:^|\\.)(?:${DATACENTER_SUFFIXES.map(s => s.replaceAll('.', String.raw`\.`)).join('|')})$`,
    'i'
);

// OVH (and its Kimsufi / So you Start brands) names dedicated servers after the
// /24 they sit in rather than an OVH domain, e.g. ns5011203.ip-51-222-254.net.
const OVH_RE = /(?:^|\.)ip-\d{1,3}-\d{1,3}-\d{1,3}\.(?:net|eu|us)$/i;

export function isDatacenterHostname(hostname: string): boolean {
    const host = hostname.replace(/\.$/, '');
    return SUFFIX_RE.test(host) || OVH_RE.test(host);
}

/** Catches clicks recorded before this check existed, or before a provider was listed. */
export function backfillDatacenterHostnames(db: Database): number {
    const hostnames = db
        .query<{ hostname: string }, []>(
            'SELECT DISTINCT hostname FROM clicks WHERE hostname IS NOT NULL AND is_datacenter = 0'
        )
        .all()
        .map(row => row.hostname)
        .filter(hostname => isDatacenterHostname(hostname));
    if (hostnames.length === 0) return 0;

    return db
        .query(
            'UPDATE clicks SET is_datacenter = 1 WHERE hostname IN (SELECT value FROM json_each(?))'
        )
        .run(JSON.stringify(hostnames)).changes;
}
