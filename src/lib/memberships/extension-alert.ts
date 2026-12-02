import { Resend } from "resend";
import { prisma } from "@/lib/prisma";
import { notifyStaff } from "@/lib/push/notify-staff";
import { ecuadorDateString } from "@/lib/timezone";
import type { User } from "@/generated/prisma/client";

/**
 * Pushing a membership's end date later gives a socio free days. It is
 * legitimate (medical rest, a closed sede) but easy to abuse, so every
 * extension leaves a note on the ficha and, unless the owner did it himself,
 * alerts management by push and email (Santiago, 1 dec 2026).
 *
 * Plain module (no "use server"): callers already checked permission and scope.
 * The note is part of the record and is awaited; the alerts are best-effort.
 */

const API_KEY = process.env.RESEND_API_KEY;
const FROM = process.env.LEAD_NOTIFY_FROM || "La Cueva <web@lacuevasrxfit.com>";
const TO =
  process.env.MANAGEMENT_ALERT_TO || process.env.LEAD_NOTIFY_TO || "santiago@grupoenroke.com";
const SITE = "https://www.lacuevasrxfit.com";

const DAY_MS = 24 * 60 * 60 * 1000;

/** Most days a single extension may add. More than this is a new plan, not a recovery. */
export const MAX_EXTENSION_DAYS = 60;

export type ExtensionRecord = {
  actor: Pick<User, "id" | "fullName" | "role">;
  member: { id: string; firstName: string; lastName: string };
  planName: string;
  oldEndsAt: Date;
  newEndsAt: Date;
  reason: string;
  /** Where it happened: the Extender screen or a manual date edit. */
  via: "extender" | "editor";
};

/** Whole days between the two end dates (what the socio gained). */
export function extensionDays(oldEndsAt: Date, newEndsAt: Date): number {
  return Math.round((newEndsAt.getTime() - oldEndsAt.getTime()) / DAY_MS);
}

export async function recordMembershipExtension(rec: ExtensionRecord): Promise<void> {
  const days = extensionDays(rec.oldEndsAt, rec.newEndsAt);
  const from = ecuadorDateString(rec.oldEndsAt);
  const to = ecuadorDateString(rec.newEndsAt);
  const how = rec.via === "extender" ? "Extender membresía" : "edición manual de la fecha";

  await prisma.memberNote.create({
    data: {
      memberId: rec.member.id,
      authorId: rec.actor.id,
      content:
        `Membresía extendida ${days} día(s) (${rec.planName}): vencía ${from}, ahora ${to}. ` +
        `Motivo: ${rec.reason}. Por ${rec.actor.fullName} vía ${how}.`,
    },
  });

  // The owner doesn't need to be told about his own change.
  if (rec.actor.role === "OWNER") return;

  const name = `${rec.member.firstName} ${rec.member.lastName}`.trim();
  const path = `/dashboard/socios/${rec.member.id}`;

  await Promise.allSettled([
    notifyStaff({
      roles: ["OWNER"],
      sede: null,
      payload: {
        title: `Membresía extendida ${days} día(s)`,
        body: `${name} · ${rec.actor.fullName}: ${rec.reason}`.slice(0, 180),
        url: path,
      },
    }),
    sendExtensionEmail({ ...rec, name, days, from, to, how, url: `${SITE}${path}` }),
  ]);
}

async function sendExtensionEmail(args: ExtensionRecord & {
  name: string; days: number; from: string; to: string; how: string; url: string;
}): Promise<void> {
  if (!API_KEY) {
    console.warn("[memberships/extension-alert] RESEND_API_KEY missing — email skipped");
    return;
  }
  try {
    const resend = new Resend(API_KEY);
    const { error } = await resend.emails.send({
      from: FROM,
      to: [TO],
      subject: `Membresía extendida ${args.days} día(s): ${args.name}`,
      text: [
        `${args.actor.fullName} extendió la membresía de ${args.name}.`,
        "",
        `Plan:     ${args.planName}`,
        `Vencía:   ${args.from}`,
        `Ahora:    ${args.to} (+${args.days} días)`,
        `Motivo:   ${args.reason}`,
        `Cómo:     ${args.how}`,
        "",
        `Ficha: ${args.url}`,
      ].join("\n"),
      html: `
        <div style="font-family:system-ui,-apple-system,sans-serif;max-width:520px">
          <h2 style="margin:0 0 8px">Membresía extendida ${args.days} día(s)</h2>
          <p style="margin:0 0 16px;color:#555">${esc(args.actor.fullName)} extendió la membresía de <strong>${esc(args.name)}</strong>.</p>
          <table style="border-collapse:collapse;font-size:14px">
            <tr><td style="padding:4px 12px 4px 0;color:#777">Plan</td><td>${esc(args.planName)}</td></tr>
            <tr><td style="padding:4px 12px 4px 0;color:#777">Vencía</td><td>${args.from}</td></tr>
            <tr><td style="padding:4px 12px 4px 0;color:#777">Ahora</td><td><strong>${args.to}</strong> (+${args.days} días)</td></tr>
            <tr><td style="padding:4px 12px 4px 0;color:#777">Motivo</td><td>${esc(args.reason)}</td></tr>
            <tr><td style="padding:4px 12px 4px 0;color:#777">Cómo</td><td>${esc(args.how)}</td></tr>
          </table>
          <p style="margin:20px 0 0"><a href="${esc(args.url)}">Abrir la ficha</a></p>
        </div>`,
    });
    if (error) console.error("[memberships/extension-alert] resend error", error);
  } catch (err) {
    console.error("[memberships/extension-alert] unexpected error", err);
  }
}

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!,
  );
}
