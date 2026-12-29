import { describe, expect, test } from 'bun:test';

import { isPublicIp, ptrName } from '../src/analytics/hostname.ts';
import { isPrivateIp } from '../src/shared/ip.ts';

describe('isPrivateIp', () => {
    test.each([
        '127.0.0.1',
        '10.1.2.3',
        '192.168.8.170',
        '172.16.0.1',
        '172.31.255.255',
        '169.254.1.1',
        '100.64.0.1',
        '0.0.0.0',
        '::1',
        '::',
        'fd12:3456::1',
        'fe80::1',
        '::ffff:192.168.8.170',
        '::FFFF:127.0.0.1',
        '::ffff:7f00:1',
        '::ffff:a9fe:a9fe'
    ])('%s is private', ip => expect(isPrivateIp(ip)).toBe(true));

    test.each([
        '8.8.8.8',
        '172.32.0.1',
        '100.128.0.1',
        '2606:6d00:341:fb00:851e:876d:c657:96f3',
        '::ffff:8.8.8.8',
        '::ffff:808:808'
    ])('%s is public', ip => expect(isPrivateIp(ip)).toBe(false));
});

describe('isPublicIp', () => {
    test('rejects private and invalid addresses', () => {
        expect(isPublicIp('8.8.8.8')).toBe(true);
        expect(isPublicIp('::ffff:8.8.8.8')).toBe(true);
        expect(isPublicIp('::ffff:10.0.0.1')).toBe(false);
        expect(isPublicIp('not an ip')).toBe(false);
    });
});

test.each([
    ['1.2.3.4', '4.3.2.1.in-addr.arpa'],
    ['203.0.113.255', '255.113.0.203.in-addr.arpa'],
    ['::ffff:8.8.4.4', '4.4.8.8.in-addr.arpa'],
    [
        '2001:db8::567:89ab',
        'b.a.9.8.7.6.5.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.8.b.d.0.1.0.0.2.ip6.arpa'
    ],
    ['not an ip', null]
])('the hostname of %s is looked up under %s', (ip, name) => expect(ptrName(ip)).toBe(name));
