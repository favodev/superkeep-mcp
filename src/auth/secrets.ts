/**
 * Takes anything that looks like a Google credential out of a text, for error
 * text that comes from somewhere else (the network layer, a library) before it
 * reaches a tool result or the terminal: tokens, sign-in cookies and signed
 * links (a media link is its own credential: whoever has it can download).
 * SuperKeep's own messages never hold these; this is the second lock.
 */
export function scrubSecrets(text: string): string {
  return text
    .replace(/aas_et\/[A-Za-z0-9._\-~+/=]+/g, 'aas_et/…')
    .replace(/oauth2_4\/[A-Za-z0-9._\-~+/=]+/g, 'oauth2_4/…')
    .replace(/ya29\.[A-Za-z0-9._\-~+/=]+/g, 'ya29.…')
    .replace(/(https?:\/\/[a-z0-9.-]*\.(?:googleusercontent|googleapis|google)\.com)\/[^\s"'<>)]*/gi, '$1/…');
}
