// Port of gpsoauth 3.0.1 (exchange_token, perform_oauth) to Node.
// Google answers "BadAuthentication" when the TLS client offers ALPN, so this
// uses node:https (no ALPN, session tickets on) and never fetch (undici always
// offers ALPN).
import https from 'node:https';

export const AUTH_URL = 'https://android.clients.google.com/auth';
export const KEEP_APP = 'com.google.android.keep';
export const GOOGLE_CLIENT_SIG = '38918a453d07199354f8b19af05ec6562ced5788';
export const KEEP_SCOPES = 'oauth2:https://www.googleapis.com/auth/memento https://www.googleapis.com/auth/reminders';

export type AuthFields = Record<string, string>;
export interface AuthResponse {
  status: number;
  fields: AuthFields;
}

export function parseAuthResponse(text: string): AuthFields {
  const fields: AuthFields = {};
  for (const line of text.split('\n')) {
    if (!line) continue;
    const i = line.indexOf('=');
    if (i === -1) fields[line] = '';
    else fields[line.slice(0, i)] = line.slice(i + 1);
  }
  return fields;
}

export type AuthPoster = (form: Record<string, string | number>) => Promise<AuthResponse>;

/** POST a form to the Android auth endpoint over node:https (no ALPN). */
export const postAuth: AuthPoster = (form) => {
  const body = new URLSearchParams(Object.entries(form).map(([k, v]) => [k, String(v)])).toString();
  return new Promise((resolve, reject) => {
    const req = https.request(
      AUTH_URL,
      {
        method: 'POST',
        headers: {
          'Accept-Encoding': 'identity',
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': 'GoogleAuth/1.4',
          'Content-Length': Buffer.byteLength(body),
        },
        agent: false,
        timeout: 30_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, fields: parseAuthResponse(Buffer.concat(chunks).toString('utf8')) }));
        res.on('error', reject);
      },
    );
    req.on('timeout', () => req.destroy(new Error('Auth request timed out')));
    req.on('error', reject);
    req.end(body);
  });
};

const DEVICE = {
  device_country: 'us',
  operatorCountry: 'us',
  lang: 'en',
  sdk_version: 17,
  google_play_services_version: 240913000,
};

/** Web oauth_token cookie (oauth2_4/…) → master token (aas_et/…). The cookie is single use. */
export function exchangeToken(email: string, oauthToken: string, androidId: string, post: AuthPoster = postAuth) {
  return post({
    accountType: 'HOSTED_OR_GOOGLE',
    Email: email,
    has_permission: 1,
    add_account: 1,
    ACCESS_TOKEN: 1,
    Token: oauthToken,
    service: 'ac2dm',
    source: 'android',
    androidId,
    ...DEVICE,
    client_sig: GOOGLE_CLIENT_SIG,
    callerSig: GOOGLE_CLIENT_SIG,
    droidguard_results: 'dummy123',
  });
}

/** Master token → short-lived access token for a scope, as an Android app. */
export function performOAuth(
  email: string,
  masterToken: string,
  androidId: string,
  opts: { service?: string; app?: string; clientSig?: string } = {},
  post: AuthPoster = postAuth,
) {
  return post({
    accountType: 'HOSTED_OR_GOOGLE',
    Email: email,
    has_permission: 1,
    EncryptedPasswd: masterToken,
    service: opts.service ?? KEEP_SCOPES,
    source: 'android',
    androidId,
    app: opts.app ?? KEEP_APP,
    client_sig: opts.clientSig ?? GOOGLE_CLIENT_SIG,
    ...DEVICE,
  });
}

/** Explain an auth failure in words a user can act on. */
export function describeAuthError(fields: AuthFields): string {
  const error = fields.Error ?? 'Unknown';
  switch (error) {
    case 'BadAuthentication':
      return 'Google rejected the credential (BadAuthentication): it was revoked, has expired or was already used.';
    case 'NeedsBrowser':
      return 'Google requires a new sign-in in the browser (NeedsBrowser).';
    case 'DeviceManagementRequiredOrSyncDisabled':
      return 'This Workspace account requires device management or has Keep sync disabled by its administrator.';
    case 'ServiceDisabled':
      return 'Google Keep is disabled for this account (ServiceDisabled). For Workspace accounts, ask the administrator.';
    default:
      return `Google auth error: ${error}${fields.ErrorDetail ? ` (${fields.ErrorDetail})` : ''}.`;
  }
}
