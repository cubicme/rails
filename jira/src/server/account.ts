// How an account becomes the opaque tag the rest of the dashboard uses, and what a valid account ID looks like.

import { createHash } from 'node:crypto';
import type { AccountId, AccountTag, Site } from '../domain';

export const ACCOUNT_ID = /^[A-Za-z0-9:_-]{1,128}$/;

export function accountTag(site: Site, accountId: AccountId): AccountTag {
  return createHash('sha256').update(`${site}\n${accountId}`).digest('base64url').slice(0, 22) as AccountTag;
}
