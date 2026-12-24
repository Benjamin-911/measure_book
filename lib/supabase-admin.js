// Server-only Supabase client for try-on writes.
//
// Never import this file from a client component. It reads
// SUPABASE_SERVICE_ROLE_KEY. The browser uses the anon key, so it cannot
// make these writes after insert/update grants and storage write policies
// are removed.

import { createClient } from '@supabase/supabase-js';
import { ApiError } from './api';

if (typeof window !== 'undefined') {
  throw new Error('lib/supabase-admin.js is server-only.');
}

/**
 * Service-role client. Do not pass the user's JWT: that would drop the
 * request back to the authenticated role and the write would be denied.
 * Throws ApiError if the key is missing or was exposed as NEXT_PUBLIC_.
 */
export function createAdminClient() {
  if (process.env.NEXT_PUBLIC_SUPABASE_SERVICE_ROLE_KEY) {
    throw new ApiError(500, 'SERVER_MISCONFIGURED', 'Server is missing Supabase configuration.');
  }

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  if (!url || !serviceKey) {
    throw new ApiError(500, 'SERVER_MISCONFIGURED', 'Server is missing Supabase configuration.');
  }

  return createClient(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
}
