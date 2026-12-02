import { NextResponse } from "next/server";
import type { EmailOtpType } from "@supabase/supabase-js";
import { createSupabaseServerClient } from "@/lib/supabase/server";

/**
 * Exchanges a hashed email token (recovery link we minted and sent via Resend)
 * for a real session cookie, then forwards to `next`.
 *
 * The token is single-use, so it is only spent on POST — when the socio taps
 * the button on /portal/confirmar. Opening the link (GET) spends nothing:
 * Outlook/Hotmail "Safe Links", Gmail scanners and WhatsApp previews all open
 * links on their own, and when GET verified the token they burned it before
 * the socio ever clicked ("este enlace ya se usó"). Links already sent point
 * here, so GET forwards them to the confirmation page.
 *
 * Separate from /auth/callback, which handles Supabase's own `?code=` flow
 * (magic links). Only same-origin relative `next` paths are honoured so a
 * crafted link can't bounce a freshly authenticated socio off-site.
 */

const OTP_TYPES: EmailOtpType[] = [
  "recovery",
  "email",
  "magiclink",
  "signup",
  "invite",
  "email_change",
];

function safeNext(raw: string | null): string {
  const next = raw ?? "/portal/nueva-clave";
  return next.startsWith("/") && !next.startsWith("//") ? next : "/portal/nueva-clave";
}

export async function GET(request: Request) {
  const url = new URL(request.url);
  const target = new URL("/portal/confirmar", url.origin);
  for (const key of ["token_hash", "type", "next"]) {
    const value = url.searchParams.get(key);
    if (value) target.searchParams.set(key, value);
  }
  return NextResponse.redirect(target);
}

export async function POST(request: Request) {
  const url = new URL(request.url);
  const form = await request.formData();
  const tokenHash = String(form.get("token_hash") ?? "");
  const rawType = String(form.get("type") ?? "");
  const type = OTP_TYPES.includes(rawType as EmailOtpType)
    ? (rawType as EmailOtpType)
    : null;
  const next = safeNext(form.get("next") ? String(form.get("next")) : null);

  if (tokenHash && type) {
    const supabase = await createSupabaseServerClient();
    const { error } = await supabase.auth.verifyOtp({ type, token_hash: tokenHash });
    if (!error) {
      // 303 so the browser follows with a GET, not a re-POST.
      return NextResponse.redirect(new URL(next, url.origin), 303);
    }
    console.warn("[auth/confirm] verifyOtp failed:", error.message);
  }

  return NextResponse.redirect(new URL("/portal/recuperar?expired=1", url.origin), 303);
}
