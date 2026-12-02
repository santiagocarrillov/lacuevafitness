import Link from "next/link";

/**
 * Landing screen of a recovery link. Opening the link spends nothing: the
 * one-time token is only used when the socio taps the button, which POSTs to
 * /auth/confirm. Mail scanners (Outlook/Hotmail Safe Links) and WhatsApp
 * previews open links by themselves; this keeps them from burning the token.
 * Plain HTML form, so it works even before any JS loads.
 */
export default async function PortalConfirmPage({
  searchParams,
}: {
  searchParams: Promise<{ token_hash?: string; type?: string; next?: string }>;
}) {
  const { token_hash, type, next } = await searchParams;

  if (!token_hash || !type) {
    return (
      <main className="portal-auth-shell">
        <div className="portal-auth-card">
          <h1>
            Enlace <em>incompleto</em>.
          </h1>
          <p className="sub">
            Este enlace no está completo. Pide uno nuevo y ábrelo directo desde el correo.
          </p>
          <p className="alt">
            <Link href="/portal/recuperar">Pedir un enlace nuevo</Link>
          </p>
        </div>
      </main>
    );
  }

  return (
    <main className="portal-auth-shell">
      <div className="portal-auth-card">
        <h1>
          Recupera tu <em>acceso</em>.
        </h1>
        <p className="sub">
          Toca el botón para crear tu contraseña nueva. El enlace sirve una sola vez.
        </p>
        <form method="post" action="/auth/confirm">
          <input type="hidden" name="token_hash" value={token_hash} />
          <input type="hidden" name="type" value={type} />
          <input type="hidden" name="next" value={next ?? "/portal/nueva-clave"} />
          <button type="submit">Crear contraseña nueva</button>
        </form>
        <p className="alt">
          <Link href="/portal/login">Volver a iniciar sesión</Link>
        </p>
      </div>
    </main>
  );
}
