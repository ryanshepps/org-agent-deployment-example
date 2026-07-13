import { createSign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { config } from '../config.js';

const TOKEN_REFRESH_MARGIN_MS = 60_000;

let cached = null;

function base64url(input) {
  return Buffer.from(input).toString('base64url');
}

function appJwt() {
  const privateKey = readFileSync(config.github.privateKeyPath, 'utf8');
  const now = Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = base64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: config.github.appId }));

  const signer = createSign('RSA-SHA256');
  signer.update(`${header}.${payload}`);
  const signature = signer.sign(privateKey).toString('base64url');

  return `${header}.${payload}.${signature}`;
}

export async function installationToken() {
  if (cached && cached.expiresAt - Date.now() > TOKEN_REFRESH_MARGIN_MS) {
    return cached.token;
  }

  const response = await fetch(
    `https://api.github.com/app/installations/${config.github.installationId}/access_tokens`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${appJwt()}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
    },
  );

  if (!response.ok) {
    throw new Error(`Failed to mint installation token (${response.status}): ${await response.text()}`);
  }

  const body = await response.json();
  cached = { token: body.token, expiresAt: new Date(body.expires_at).getTime() };
  return cached.token;
}
