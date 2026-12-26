/**
 * Page query parameters a site's view doesn't keep: their names suggest secrets, like the
 * tokens and codes on password-reset and sign-in pages. Matched as a word of the name
 * (`reset_token`, `user[email]`, and `resetToken` or `CSRFToken` once camelCase is split),
 * or glued forms that are common on their own (`apikey`, `PHPSESSID`, `PHPSessID`).
 */
const SECRET_PARAM_RE =
    /(?:^|[^a-z\d])(?:token|code|secret|pass(?:word|wd)?|pwd|auth|session|sid|sig(?:nature)?|key|jwt|otp|nonce|state|email|csrf|xsrf|apikey|sessionid|sessid|phpsessid|jsessionid)(?:$|[^a-z\d])/i;

/** Whether a query parameter's name suggests a secret (SECRET_PARAM_RE). */
export function isSecretParam(name: string): boolean {
    // Whole first, for the glued forms; then split into words: an acronym from the word
    // after it (CSRF|Token), and a lowercase letter or digit from a capital (reset|Token).
    const words = name
        .replaceAll(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
        .replaceAll(/([a-z\d])([A-Z])/g, '$1_$2');
    return SECRET_PARAM_RE.test(name) || SECRET_PARAM_RE.test(words);
}

/** Drops a URL's login, fragment and query parameters that look like secrets, in place. */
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
