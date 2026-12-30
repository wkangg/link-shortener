/**
 * Names that suggest secrets, as on password-reset and sign-in pages. Matched as a word of the
 * name (`reset_token`, `user[email]`, and `resetToken` once camelCase is split), or as glued forms
 * common on their own (`apikey`, `PHPSESSID`).
 */
const SECRET_PARAM_RE =
    /(?:^|[^a-z\d])(?:token|code|secret|pass(?:word|wd)?|pwd|auth|session|sid|sig(?:nature)?|key|jwt|otp|nonce|state|email|csrf|xsrf|apikey|sessionid|sessid|phpsessid|jsessionid)(?:$|[^a-z\d])/i;

export function isSecretParam(name: string): boolean {
    // Whole first, for the glued forms; then split into words: an acronym from the word
    // after it (CSRF|Token), and a lowercase letter or digit from a capital (reset|Token).
    const words = name
        .replaceAll(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
        .replaceAll(/([a-z\d])([A-Z])/g, '$1_$2');
    return SECRET_PARAM_RE.test(name) || SECRET_PARAM_RE.test(words);
}

export function scrub(url: URL): URL {
    url.username = '';
    url.password = '';
    url.hash = '';
    // A copy of the keys: deleting while iterating the live list would skip some.
    for (const key of new Set(url.searchParams.keys())) {
        if (isSecretParam(key)) url.searchParams.delete(key);
    }
    return url;
}
