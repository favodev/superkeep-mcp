/**
 * Safe description of a secret for logs and terminals: its type prefix (when it
 * has one, like "aas_et/" or "ya29.") and its length. Never the value.
 */
export function describeSecret(secret: string | undefined | null): string {
  if (!secret) return '(none)';
  const prefix = secret.match(/^[a-z0-9_]{2,10}[/.]/i)?.[0] ?? '';
  return `${prefix}… (${secret.length} chars)`;
}

/** Remove anything that looks like a Google credential from a string (for error messages). */
export function scrubSecrets(text: string): string {
  return text
    .replace(/aas_et\/[A-Za-z0-9._\-~+/=]+/g, 'aas_et/…')
    .replace(/oauth2_4\/[A-Za-z0-9._\-~+/=]+/g, 'oauth2_4/…')
    .replace(/ya29\.[A-Za-z0-9._\-~+/=]+/g, 'ya29.…');
}
