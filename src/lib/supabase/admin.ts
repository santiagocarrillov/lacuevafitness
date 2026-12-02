import { createClient } from "@supabase/supabase-js";

/**
 * Server-only Supabase admin client. Uses SERVICE_ROLE_KEY which bypasses RLS.
 * Never expose this to the browser. Only import from server-side files
 * (server actions, route handlers, server components).
 */
export function createSupabaseAdminClient() {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    { auth: { autoRefreshToken: false, persistSession: false } },
  );
}

/**
 * Find a Supabase auth user by email. The admin SDK has no getByEmail and
 * `listUsers()` with no arguments returns only the first 50 users, so a plain
 * call silently misses most accounts once the project grows past that. Pages
 * through every user instead.
 */
export async function findAuthUserByEmail(email: string) {
  const admin = createSupabaseAdminClient();
  const target = email.trim().toLowerCase();
  const perPage = 1000;
  for (let page = 1; page <= 50; page++) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage });
    if (error) throw error;
    const match = data.users.find((u) => u.email?.toLowerCase() === target);
    if (match) return match;
    if (data.users.length < perPage) return null;
  }
  return null;
}
