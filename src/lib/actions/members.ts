"use server";

import { SEARCH_SOURCES, idsMatching } from "@/lib/text-search";
import { revalidatePath } from "next/cache";
import { applyPlanToMember, linkMemberToLead } from "@/lib/member-lifecycle";
import { prisma } from "@/lib/prisma";
import { Sede, MemberStatus, MembershipState, PaymentMethod, PaymentStatus } from "@/generated/prisma/client";
import { headers } from "next/headers";
import { requireAuth, can, getSedeScope } from "@/lib/auth";
import type { Prisma, Sex, TaxIdType, User } from "@/generated/prisma/client";
import { guessTaxIdType, taxIdError } from "@/lib/invoicing/core";
import { presetStart } from "@/lib/list-filters";
import { getPaymentStandings, type PaymentStanding } from "@/lib/payments/standing";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { createPasswordRecovery, sendPortalInviteEmail } from "@/lib/account/recovery";
import { MAX_EXTENSION_DAYS, recordMembershipExtension } from "@/lib/memberships/extension-alert";

const PAYMENT_FILTER: Record<string, PaymentStanding> = {
  al_dia: "AL_DIA",
  por_verificar: "POR_VERIFICAR",
  atrasado: "ATRASADO",
  vencido: "VENCIDO",
  sin_plan: "SIN_PLAN",
};

// ── Guards ──────────────────────────────────────────────────────────
// Server actions are public POST endpoints: every export checks its caller.

/** Any staff member may read socio data (not socios themselves). */
async function requireMemberViewer(): Promise<User> {
  const user = await requireAuth();
  if (!can.viewMembers(user)) throw new Error("No autorizado");
  return user;
}

/** Front desk (OWNER / ACCOUNTING / ADMIN) writes socio records. */
async function requireMemberManager(): Promise<User> {
  const user = await requireAuth();
  if (!can.manageMembers(user)) throw new Error("No autorizado");
  return user;
}

/**
 * Scoped admins only change socios who train at their sede — primary OR
 * secondary, since a socio with a secondary sede is served at both counters.
 */
async function assertMemberInScope(user: User, memberId: string) {
  const scope = getSedeScope(user);
  if (!scope) return;
  const m = await prisma.member.findUnique({
    where: { id: memberId },
    select: { sede: true, secondarySede: true },
  });
  if (!m) throw new Error("Socio no encontrado");
  if (m.sede !== scope && m.secondarySede !== scope) throw new Error("No autorizado");
}

// ── List / Search ───────────────────────────────────────────────────

export async function getMembers({
  sede,
  status,
  search,
  membership,
  payment,
  frequency,
  joined,
  page = 1,
  pageSize = 50,
}: {
  sede?: Sede;
  /** One or more MemberStatus, comma separated. */
  status?: string;
  search?: string;
  /** al_dia | por_vencer (≤7 días) | vencida | sin_plan */
  membership?: string;
  /** Payment standing, comma separated: al_dia | por_verificar | atrasado | vencido | sin_plan */
  payment?: string;
  /** Visits in the last 30 days: 0 | 1-4 | 5-11 | 12+ */
  frequency?: string;
  /** Joined since (list-filters preset). */
  joined?: string;
  page?: number;
  pageSize?: number;
}) {
  const user = await requireMemberViewer();
  const effectiveSede = getSedeScope(user) ?? sede;

  const where: Prisma.MemberWhereInput = {};
  const and: Prisma.MemberWhereInput[] = [];
  if (effectiveSede) where.sede = effectiveSede;
  const statuses = (status ?? "").split(",").filter((s): s is MemberStatus => (Object.values(MemberStatus) as string[]).includes(s));
  if (statuses.length) where.status = { in: statuses };
  const joinedSince = presetStart(joined);
  if (joinedSince) where.joinedAt = { gte: joinedSince };

  const now = new Date();
  const in7 = new Date(now.getTime() + 7 * 86_400_000);
  // Daily passes are billed apart: they never count as "the plan".
  const realPlan = { plan: { billingCycle: { not: "ONE_TIME" as const } } };
  if (membership === "al_dia") and.push({ memberships: { some: { ...realPlan, state: "ACTIVE", endsAt: { gt: in7 } } } });
  else if (membership === "por_vencer") and.push({ memberships: { some: { ...realPlan, state: "ACTIVE", endsAt: { gte: now, lte: in7 } } } });
  else if (membership === "vencida")
    and.push(
      { memberships: { some: realPlan } },
      { memberships: { none: { ...realPlan, state: "ACTIVE", endsAt: { gte: now } } } },
    );
  else if (membership === "sin_plan") and.push({ memberships: { none: realPlan } });

  if (frequency) {
    const ranges: Record<string, [number, number]> = { "1-4": [1, 4], "5-11": [5, 11], "12+": [12, Infinity] };
    const visits = await prisma.attendance.groupBy({
      by: ["memberId"],
      where: { recordedAt: { gte: new Date(now.getTime() - 30 * 86_400_000) } },
      _count: { _all: true },
    });
    if (frequency === "0") and.push({ id: { notIn: visits.map((v) => v.memberId) } });
    else if (ranges[frequency]) {
      const [lo, hi] = ranges[frequency];
      and.push({ id: { in: visits.filter((v) => v._count._all >= lo && v._count._all <= hi).map((v) => v.memberId) } });
    }
  }
  if (and.length) where.AND = and;
  // Hide ONLY the empty auto-provisioned preview stubs (created so a staff
  // member can open the socio app without a real ficha): linked to a staff user,
  // still status LEAD, and with no memberships AND no attendance. Any staff
  // member who actually trains — has attendance, an evaluation, etc. — stays
  // visible so the nutritionist/coach can log their body comp and tests.
  where.NOT = {
    user: { role: { not: "MEMBER" } },
    status: "LEAD",
    memberships: { none: {} },
    attendance: { none: {} },
  };
  if (search) {
    // Accent- and case-insensitive, every word in any field ("maria rojas").
    const ids = await idsMatching(SEARCH_SOURCES.member, search);
    if (ids) where.id = { in: ids };
  }
  if (payment) {
    // The standing is computed in JS (cuotas + loose payments), so filter by id.
    const wanted = new Set(payment.split(",").map((v) => PAYMENT_FILTER[v]).filter(Boolean));
    const all = await getPaymentStandings(where);
    const ids = [...all].filter(([, d]) => wanted.has(d.standing)).map(([id]) => id);
    where.AND = [...and, { id: { in: ids } }];
  }

  const thirtyDaysAgo = new Date();
  thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

  const [members, total] = await Promise.all([
    prisma.member.findMany({
      where,
      orderBy: [{ lastName: "asc" }, { firstName: "asc" }],
      skip: (page - 1) * pageSize,
      take: pageSize,
      include: {
        memberships: {
          orderBy: { endsAt: "desc" },
          take: 1,
          include: { plan: true },
        },
        // Visits in the last 30 days → drives the attendance-frequency badge.
        _count: {
          select: { attendance: { where: { recordedAt: { gte: thirtyDaysAgo } } } },
        },
      },
    }),
    prisma.member.count({ where }),
  ]);
  const standings = Object.fromEntries(await getPaymentStandings({ id: { in: members.map((m) => m.id) } }));

  return {
    members,
    standings,
    total,
    page,
    pageSize,
    totalPages: Math.ceil(total / pageSize),
  };
}

// ── Get single member ───────────────────────────────────────────────

export async function getMember(id: string) {
  // Not sede-scoped on purpose: the ficha is reachable across sedes (visitors
  // registered from the other sede, the inbox, tasks), same as before.
  await requireMemberViewer();
  return prisma.member.findUnique({
    where: { id },
    include: {
      memberships: {
        orderBy: { startsAt: "desc" },
        include: { plan: true },
      },
      payments: {
        where: { status: { not: "VOIDED" } },
        orderBy: { paidAt: "desc" },
        take: 30,
        include: { membership: { include: { plan: true } } },
      },
      attendance: {
        orderBy: { recordedAt: "desc" },
        take: 20,
        include: { classSession: { include: { schedule: true } } },
      },
      evaluations: { orderBy: { startedAt: "desc" }, take: 5 },
      bodyCompositions: {
        orderBy: { measuredAt: "desc" },
        include: { recordedBy: { select: { fullName: true } } },
      },
      clinicalMarkers: {
        orderBy: { measuredAt: "desc" },
        include: { recordedBy: { select: { fullName: true } } },
      },
      testResults: { orderBy: { recordedAt: "desc" }, take: 20 },
      trainingLevels: { orderBy: { assignedAt: "desc" }, take: 1 },
      goals: { orderBy: { createdAt: "desc" } },
      lead: {
        include: {
          interactions: { orderBy: { occurredAt: "desc" }, take: 5 },
          conversation: { select: { id: true, lastInboundAt: true, lastOutboundAt: true } },
          owner: { select: { fullName: true } },
        },
      },
      conversation: { select: { id: true, lastInboundAt: true, lastOutboundAt: true } },
    },
  });
}

// ── Create ──────────────────────────────────────────────────────────

export async function createMember(data: {
  firstName: string;
  lastName: string;
  email?: string;
  phone?: string;
  dateOfBirth?: string;
  address?: string;
  occupation?: string;
  emergencyName?: string;
  emergencyPhone?: string;
  sede: Sede;
  secondarySede?: Sede | null;
  status?: MemberStatus;
  notes?: string;
}) {
  const user = await requireMemberManager();
  const scope = getSedeScope(user);
  if (scope && data.sede !== scope && data.secondarySede !== scope) {
    throw new Error("Solo puedes registrar socios de tu sede.");
  }

  // Pre-check email uniqueness for a friendly error
  if (data.email) {
    const existing = await prisma.member.findUnique({ where: { email: data.email } });
    if (existing) {
      throw new Error(`Ya existe un socio con el email ${data.email} (${existing.firstName} ${existing.lastName}).`);
    }
  }

  try {
    const member = await prisma.member.create({
      data: {
        firstName: data.firstName,
        lastName: data.lastName,
        email: data.email || undefined,
        phone: data.phone || undefined,
        dateOfBirth: data.dateOfBirth ? new Date(data.dateOfBirth) : undefined,
        address: data.address || undefined,
        occupation: data.occupation || undefined,
        emergencyName: data.emergencyName || undefined,
        emergencyPhone: data.emergencyPhone || undefined,
        sede: data.sede,
        secondarySede: data.secondarySede && data.secondarySede !== data.sede ? data.secondarySede : undefined,
        // Sin plan todavía: "Sin plan" (LEAD). El estado lo pone el plan que se
        // asigne después (applyPlanToMember) — nacer en ACTIVE inflaba el KPI de
        // socios activos con gente que nunca pagó una mensualidad.
        status: data.status ?? MemberStatus.LEAD,
        notes: data.notes || undefined,
      },
    });

    // Atarlo a su lead desde el minuto cero. Es la enfermedad de fondo: 1437 de
    // 1441 socios tenían leadId en null y el embudo vivía ciego a lo que pasaba
    // en el gimnasio.
    await prisma.$transaction(async (tx) => {
      await linkMemberToLead(tx, member.id);
    });

    revalidatePath("/dashboard/socios");
    revalidatePath("/dashboard/leads");
    return member;
  } catch (err: unknown) {
    // Surface unique constraint as a clean message
    if (err && typeof err === "object" && "code" in err && (err as { code: string }).code === "P2002") {
      throw new Error("Ya existe un socio con ese email o teléfono.");
    }
    throw err;
  }
}

// ── Update ──────────────────────────────────────────────────────────

export async function updateMember(
  id: string,
  data: {
    firstName?: string;
    lastName?: string;
    email?: string | null;
    phone?: string | null;
    dateOfBirth?: string | null;
    address?: string | null;
    occupation?: string | null;
    emergencyName?: string | null;
    emergencyPhone?: string | null;
    sede?: Sede;
    secondarySede?: Sede | null;
    status?: MemberStatus;
    notes?: string | null;
    sex?: Sex | null;
    /** Cédula, RUC o pasaporte; el tipo se deduce de los dígitos. "" lo borra. */
    taxId?: string | null;
  },
): Promise<{ ok: true } | { ok: false; error: string }> {
  // Se DEVUELVE el error en vez de lanzarlo: en producción Next borra el mensaje
  // de cualquier error lanzado por una server action, y la admin veía «An error
  // occurred in the Server Components render…» en vez de «ese email ya es de X».
  const actor = await requireAuth();
  if (!can.viewMembers(actor)) return { ok: false, error: "No autorizado." };
  // Front desk edits everything (sede included). Other staff — the nutritionist,
  // who helps socios get into the app, and coaches — only fix contact data.
  if (!can.manageMembers(actor)) data = { email: data.email, phone: data.phone };
  // Admins with a sede only edit socios who train there (primary or secondary),
  // and can't move a socio to the other sede: transfers go through someone who
  // sees both (owner / accounting).
  const scope = getSedeScope(actor);
  if (scope) {
    try {
      await assertMemberInScope(actor, id);
    } catch {
      return { ok: false, error: "Este socio es de otra sede: no puedes editarlo." };
    }
    if (data.sede && data.sede !== scope) {
      return { ok: false, error: "No puedes pasar un socio a otra sede. Pídeselo a Santiago o a Isabel." };
    }
  }

  // Each field may come alone (edit in place on the ficha). A field that is
  // present but blank means "clear it"; an absent field is left untouched.
  const blank = (v: string | null | undefined) => (v === undefined ? undefined : v?.trim() || null);
  const email = data.email === undefined ? undefined : data.email?.trim().toLowerCase() || null;
  if (data.firstName !== undefined && !data.firstName.trim()) return { ok: false, error: "El nombre no puede quedar vacío." };
  let dateOfBirth: Date | null | undefined = undefined;
  if (data.dateOfBirth !== undefined) {
    if (!data.dateOfBirth) dateOfBirth = null;
    else if (!/^\d{4}-\d{2}-\d{2}$/.test(data.dateOfBirth)) return { ok: false, error: "Fecha de nacimiento no válida." };
    else dateOfBirth = new Date(`${data.dateOfBirth}T00:00:00Z`);
  }
  let tax: { taxId: string | null; taxIdType: TaxIdType | null } | undefined = undefined;
  if (data.taxId !== undefined) {
    const v = data.taxId?.trim() ?? "";
    if (!v) tax = { taxId: null, taxIdType: null };
    else {
      const type = guessTaxIdType(v);
      const err = taxIdError(type, v);
      if (err) return { ok: false, error: err };
      tax = { taxId: v, taxIdType: type };
    }
  }

  // Email is @unique. Pre-check against OTHER members so a collision surfaces as a
  // clean message instead of an unhandled P2002 that crashes the socio page (bug #5).
  if (email) {
    const clash = await prisma.member.findFirst({
      where: { email: { equals: email, mode: "insensitive" }, id: { not: id } },
      select: { id: true, firstName: true, lastName: true },
    });
    if (clash) {
      return {
        ok: false,
        error: `Ya existe otro socio con el email ${email} (${clash.firstName} ${clash.lastName}).`,
      };
    }
  }

  // If the socio already uses the app, their login email must follow the ficha —
  // otherwise they keep logging in with the old one and "olvidé mi contraseña"
  // (which looks the ficha email up) can't find them.
  const current = await prisma.member.findUnique({
    where: { id },
    select: { email: true, sede: true, secondarySede: true, user: { select: { id: true, role: true, supabaseUserId: true } } },
  });
  if (!current) return { ok: false, error: "Socio no encontrado." };
  if (email === null && current.user) {
    return { ok: false, error: "Usa la app con ese correo: no se puede dejar vacío." };
  }
  const emailChanged = email !== undefined && email !== (current.email?.toLowerCase() ?? null);
  const login = emailChanged ? current.user : null;
  // With a login the new email is never null (refused above); this is the narrowed value.
  const loginEmail = email ?? undefined;
  if (login && login.role !== "MEMBER") {
    return { ok: false, error: "Esta ficha es de alguien del staff: su correo se cambia en Usuarios." };
  }
  if (login) {
    const taken = await prisma.user.findFirst({
      where: { email: { equals: loginEmail, mode: "insensitive" }, id: { not: login.id } },
      select: { id: true },
    });
    if (taken) return { ok: false, error: `El correo ${email} ya tiene una cuenta en la app.` };
  }

  let authEmailMoved = false;
  try {
    if (login?.supabaseUserId) {
      const { error } = await createSupabaseAdminClient().auth.admin.updateUserById(login.supabaseUserId, {
        email: loginEmail,
        email_confirm: true,
      });
      if (error) return { ok: false, error: `No se pudo cambiar el correo de acceso: ${error.message}` };
      authEmailMoved = true;
    }

    await prisma.$transaction([
      prisma.member.update({
        where: { id },
        data: {
          firstName: data.firstName?.trim(),
          lastName: data.lastName === undefined ? undefined : data.lastName.trim(),
          status: data.status,
          sede: data.sede,
          sex: data.sex,
          dateOfBirth,
          email,
          phone: blank(data.phone),
          address: blank(data.address),
          occupation: blank(data.occupation),
          emergencyName: blank(data.emergencyName),
          emergencyPhone: blank(data.emergencyPhone),
          notes: blank(data.notes),
          ...(tax ?? {}),
          // Secondary sede is attendance-only; never equal to the primary.
          // Moving the primary sede onto the secondary one clears the secondary.
          ...(data.secondarySede === undefined && data.sede && data.sede === current.secondarySede ? { secondarySede: null } : {}),
          ...(data.secondarySede !== undefined
            ? {
                secondarySede:
                  data.secondarySede && data.secondarySede !== (data.sede ?? current.sede) ? data.secondarySede : null,
              }
            : {}),
        },
      }),
      ...(login ? [prisma.user.update({ where: { id: login.id }, data: { email: loginEmail } })] : []),
    ]);

    revalidatePath("/dashboard/socios");
    revalidatePath(`/dashboard/socios/${id}`);
    return { ok: true };
  } catch (err: unknown) {
    // Keep the login email and the ficha in sync: undo the auth change if the DB write failed.
    if (authEmailMoved && login?.supabaseUserId && current.email) {
      await createSupabaseAdminClient()
        .auth.admin.updateUserById(login.supabaseUserId, { email: current.email, email_confirm: true })
        .catch(() => undefined);
    }
    // Fallback for the race where the email is taken between the pre-check and update.
    if (err && typeof err === "object" && "code" in err && (err as { code: string }).code === "P2002") {
      return { ok: false, error: "Ya existe otro socio con ese email." };
    }
    console.error("updateMember", id, err);
    return { ok: false, error: "No se pudo actualizar la información." };
  }
}

// ── Deactivate (churn) ──────────────────────────────────────────────

export async function churnMember(id: string, reason?: string) {
  const user = await requireMemberManager();
  await assertMemberInScope(user, id);

  await prisma.member.update({
    where: { id },
    data: {
      status: MemberStatus.CHURNED,
      churnedAt: new Date(),
      churnReason: reason,
    },
  });

  // Cancel active memberships
  await prisma.membership.updateMany({
    where: { memberId: id, state: MembershipState.ACTIVE },
    data: { state: MembershipState.CANCELED, canceledAt: new Date() },
  });

  revalidatePath("/dashboard/socios");
  revalidatePath(`/dashboard/socios/${id}`);
}

// ── Reactivate ──────────────────────────────────────────────────────

export async function reactivateMember(id: string) {
  const user = await requireMemberManager();
  await assertMemberInScope(user, id);

  await prisma.member.update({
    where: { id },
    data: {
      status: MemberStatus.ACTIVE,
      churnedAt: null,
      churnReason: null,
    },
  });

  revalidatePath("/dashboard/socios");
  revalidatePath(`/dashboard/socios/${id}`);
}

// ── Assign membership ───────────────────────────────────────────────

export async function assignMembership(data: {
  memberId: string;
  planId: string;
  startsAt?: string;
}) {
  const user = await requireAuth();
  if (!can.editMembership(user)) throw new Error("No autorizado");
  await assertMemberInScope(user, data.memberId);

  const plan = await prisma.membershipPlan.findUniqueOrThrow({
    where: { id: data.planId },
  });

  const startsAt = data.startsAt ? new Date(data.startsAt) : new Date();
  const endsAt = new Date(startsAt);
  endsAt.setDate(endsAt.getDate() + plan.durationDays);

  const membership = await prisma.$transaction(async (tx) => {
    const created = await tx.membership.create({
      data: {
        memberId: data.memberId,
        planId: data.planId,
        state: MembershipState.ACTIVE,
        startsAt,
        endsAt,
      },
    });

    // El estado lo decide el plan, no un ACTIVE fijo: las dos semanas de $9 son
    // evaluación, no una venta. Aquí también se ata el socio a su lead y se mueve
    // el embudo — antes el alta guardaba la venta y el embudo seguía mostrando cero.
    await applyPlanToMember(tx, data.memberId, plan.billingCycle);
    return created;
  });

  revalidatePath("/dashboard/socios");
  revalidatePath("/dashboard/leads");
  revalidatePath("/dashboard/comunicacion");
  revalidatePath(`/dashboard/socios/${data.memberId}`);
  return membership;
}

// ── Renew membership (month-to-month) ────────────────────────────────
//
// Each renewal is its OWN membership record, chained after the previous one
// (startsAt = previous endsAt, or today if the socio already lapsed). The
// previous membership is marked EXPIRED so only one is ACTIVE at a time and the
// ficha shows a clean per-month history. Optionally registers the month's
// payment in the same step, linked to the new membership.
export async function renewMembership(data: {
  memberId: string;
  fromMembershipId: string;
  planId?: string; // defaults to the previous membership's plan
  customPriceCents?: number | null; // defaults to the previous membership's custom price
  startsAt?: string; // override; defaults to the chained date
  payment?: {
    amountCents: number;
    method: PaymentMethod;
    paidAt?: string;
    depositorName?: string;
    bankReference?: string;
    bankEntity?: string;
    notes?: string;
  };
}) {
  const user = await requireAuth();
  if (!can.editMembership(user)) throw new Error("No autorizado");

  const prev = await prisma.membership.findUniqueOrThrow({
    where: { id: data.fromMembershipId },
    include: { member: true },
  });
  if (prev.memberId !== data.memberId) throw new Error("Membresía no corresponde al socio");

  const planId = data.planId ?? prev.planId;
  const plan = await prisma.membershipPlan.findUniqueOrThrow({ where: { id: planId } });

  // Chain without gaps: start when the previous one ends, unless the socio
  // already lapsed (endsAt in the past) — then start today.
  const now = new Date();
  const chainStart = new Date(prev.endsAt) > now ? new Date(prev.endsAt) : now;
  const startsAt = data.startsAt ? new Date(data.startsAt) : chainStart;
  const endsAt = new Date(startsAt);
  endsAt.setDate(endsAt.getDate() + plan.durationDays);

  const customPriceCents =
    data.customPriceCents !== undefined ? data.customPriceCents : prev.customPriceCents;

  const membership = await prisma.$transaction(async (tx) => {
    // Close out the previous membership so only one is ACTIVE at a time.
    if (prev.state === MembershipState.ACTIVE) {
      await tx.membership.update({
        where: { id: prev.id },
        data: { state: MembershipState.EXPIRED },
      });
    }

    const created = await tx.membership.create({
      data: {
        memberId: data.memberId,
        planId,
        state: MembershipState.ACTIVE,
        customPriceCents,
        paymentMethod: prev.paymentMethod,
        startsAt,
        endsAt,
      },
    });

    // Renovar con un plan real convierte: es el paso de evaluación a socio activo,
    // que es justo la tasa que Santiago quiere medir.
    await applyPlanToMember(tx, data.memberId, plan.billingCycle);

    if (data.payment) {
      const isCash = data.payment.method === PaymentMethod.CASH;
      const status: PaymentStatus = isCash ? PaymentStatus.SUCCEEDED : PaymentStatus.PENDING;
      const paidAt = data.payment.paidAt
        ? new Date(data.payment.paidAt)
        : isCash
          ? new Date()
          : undefined;
      await tx.payment.create({
        data: {
          memberId: data.memberId,
          membershipId: created.id,
          amountCents: data.payment.amountCents,
          currency: "USD",
          method: data.payment.method,
          status,
          paidAt,
          depositorName: data.payment.depositorName || undefined,
          bankReference: data.payment.bankReference || undefined,
          bankEntity: data.payment.bankEntity || undefined,
          isPoolEntry: false,
          sede: prev.member.sede,
          recordedByUserId: user.id,
          notes: data.payment.notes || undefined,
        },
      });
    }

    return created;
  });

  revalidatePath("/dashboard/socios");
  revalidatePath(`/dashboard/socios/${data.memberId}`);
  return membership;
}

// ── Extend membership (recover days: medical rest, etc.) ────────────
//
// Pushes the end date of the socio's latest real membership forward by the
// days management recognizes. Always counted from the current end date, never
// from today: days lost while it was running get appended, so a lapsed socio
// is not quietly given a fresh period. Every extension leaves a note and alerts
// management (recordMembershipExtension) — it gives away free days.

export async function extendMembership(data: {
  memberId: string;
  days: number;
  reason: string;
}): Promise<{ ok: true; endsAt: string } | { ok: false; error: string }> {
  const user = await requireAuth();
  if (!can.editMembership(user)) return { ok: false, error: "No autorizado." };

  const days = Math.trunc(Number(data.days));
  if (!Number.isFinite(days) || days < 1 || days > MAX_EXTENSION_DAYS) {
    return { ok: false, error: `Los días deben estar entre 1 y ${MAX_EXTENSION_DAYS}.` };
  }
  const reason = String(data.reason ?? "").replace(/\s+/g, " ").trim();
  if (reason.length < 10) {
    return { ok: false, error: "Escribe el motivo (por ejemplo: reposo médico con certificado de 12 días)." };
  }

  const scope = getSedeScope(user);
  const member = await prisma.member.findFirst({
    where: scope
      ? { id: data.memberId, OR: [{ sede: scope }, { secondarySede: scope }] }
      : { id: data.memberId },
    select: {
      id: true, firstName: true, lastName: true,
      memberships: {
        where: { plan: { billingCycle: { not: "ONE_TIME" } } },
        orderBy: { endsAt: "desc" },
        take: 1,
        select: { id: true, state: true, endsAt: true, plan: { select: { name: true } } },
      },
    },
  });
  if (!member) return { ok: false, error: "Socio no encontrado." };
  const latest = member.memberships[0];
  if (!latest) return { ok: false, error: "El socio no tiene una membresía que extender." };
  if (latest.state !== MembershipState.ACTIVE && latest.state !== MembershipState.EXPIRED) {
    return { ok: false, error: "Solo se extienden membresías pagadas (activas o vencidas)." };
  }

  const oldEndsAt = new Date(latest.endsAt);
  const newEndsAt = new Date(oldEndsAt);
  newEndsAt.setDate(newEndsAt.getDate() + days);

  await prisma.membership.update({
    where: { id: latest.id },
    data: {
      endsAt: newEndsAt,
      // A lapsed membership that is valid again counts as active again.
      ...(latest.state === MembershipState.EXPIRED && newEndsAt > new Date()
        ? { state: MembershipState.ACTIVE }
        : {}),
    },
  });

  await recordMembershipExtension({
    actor: user,
    member,
    planName: latest.plan.name,
    oldEndsAt,
    newEndsAt,
    reason,
    via: "extender",
  });

  revalidatePath("/dashboard/socios");
  revalidatePath(`/dashboard/socios/${member.id}`);
  return { ok: true, endsAt: newEndsAt.toISOString() };
}

// ── Get membership plans ────────────────────────────────────────────

export async function getMembershipPlans() {
  await requireMemberViewer();
  return prisma.membershipPlan.findMany({
    where: { active: true },
    orderBy: { durationDays: "asc" },
  });
}

// ── Stats ───────────────────────────────────────────────────────────

export async function getMemberStats(sede?: Sede) {
  // Headline counts only. The socios page shows both sedes' totals to every
  // staff member, so this is not sede-scoped (unlike the member list).
  await requireMemberViewer();
  const sedeFilter = sede ? { sede } : {};

  const [total, active, trial, paused, churned] = await Promise.all([
    prisma.member.count({ where: sedeFilter }),
    prisma.member.count({ where: { ...sedeFilter, status: MemberStatus.ACTIVE } }),
    prisma.member.count({ where: { ...sedeFilter, status: MemberStatus.TRIAL } }),
    prisma.member.count({ where: { ...sedeFilter, status: MemberStatus.PAUSED } }),
    prisma.member.count({ where: { ...sedeFilter, status: MemberStatus.CHURNED } }),
  ]);

  return { total, active, trial, paused, churned };
}

// ── Portal invite codes ─────────────────────────────────────────────

/** Days an issued invite code stays valid before the socio must be re-invited.
 *  Module-local: a "use server" file may only export async functions. */
const PORTAL_INVITE_TTL_DAYS = 14;

// Unambiguous alphabet (no 0/O, 1/I/L) — the code is typed by hand on a phone.
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

function randomInviteCode(): string {
  let raw = "";
  for (let i = 0; i < 8; i++) {
    raw += CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)];
  }
  // Grouped for readability: ABCD-2345. Stored with the dash so what the admin
  // copies is exactly what the socio types.
  return `${raw.slice(0, 4)}-${raw.slice(4)}`;
}

export type PortalInviteResult =
  | { ok: true; code: string; expiresAt: string }
  | { ok: false; error: string };

/**
 * Issue (or re-issue) a one-time portal invite code for a socio. Front desk and
 * the nutritionist (can.managePortalAccess).
 * The code is returned once for the admin to send (e.g. WhatsApp); the socio
 * redeems it at /portal/signup. Regenerating replaces any prior unused code.
 */
export async function generatePortalInvite(memberId: string): Promise<PortalInviteResult> {
  const actor = await requireAuth();
  if (!can.managePortalAccess(actor)) return { ok: false, error: "No autorizado." };

  const member = await prisma.member.findUnique({
    where: { id: memberId },
    select: { id: true, email: true, userId: true },
  });
  if (!member) return { ok: false, error: "Socio no encontrado." };
  if (member.userId) {
    return { ok: false, error: "Este socio ya tiene la app activa." };
  }
  if (!member.email) {
    return { ok: false, error: "El socio no tiene email. Agrega uno antes de invitar." };
  }

  const expiresAt = new Date(Date.now() + PORTAL_INVITE_TTL_DAYS * 24 * 60 * 60 * 1000);

  // Retry on the (rare) unique-collision so a clash never surfaces to the admin.
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = randomInviteCode();
    try {
      await prisma.member.update({
        where: { id: memberId },
        data: { portalInviteCode: code, portalInviteCodeExpiresAt: expiresAt },
      });
      revalidatePath(`/dashboard/socios/${memberId}`);
      return { ok: true, code, expiresAt: expiresAt.toISOString() };
    } catch (err: unknown) {
      // P2002 = unique constraint failed → collided code, try again.
      if (typeof err === "object" && err && "code" in err && (err as { code?: string }).code === "P2002") {
        continue;
      }
      throw err;
    }
  }
  return { ok: false, error: "No se pudo generar el código. Intenta de nuevo." };
}

/** Cancel an outstanding invite code so it can no longer be redeemed. Admin-only. */
export async function revokePortalInvite(memberId: string): Promise<{ ok: boolean; error?: string }> {
  const actor = await requireAuth();
  if (!can.managePortalAccess(actor)) return { ok: false, error: "No autorizado." };

  await prisma.member.update({
    where: { id: memberId },
    data: { portalInviteCode: null, portalInviteCodeExpiresAt: null },
  });
  revalidatePath(`/dashboard/socios/${memberId}`);
  return { ok: true };
}

// ── Portal account troubleshooting (admin) ──────────────────────────

/** Temporary password an admin hands over in person / by WhatsApp. Same
 *  unambiguous alphabet as the invite code — it gets dictated out loud. */
function randomTempPassword(): string {
  let pw = "";
  for (let i = 0; i < 10; i++) {
    pw += CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)];
  }
  return pw;
}

/**
 * Email the socio their current invite code. The admin still sees the code on
 * screen — WhatsApp is the channel that actually gets read — this is the
 * "reenviar invitación" shortcut for socios who do check email.
 */
export async function emailPortalInvite(
  memberId: string,
): Promise<{ ok: boolean; error?: string }> {
  const actor = await requireAuth();
  if (!can.managePortalAccess(actor)) return { ok: false, error: "No autorizado." };

  const member = await prisma.member.findUnique({
    where: { id: memberId },
    select: {
      email: true, firstName: true, lastName: true,
      portalInviteCode: true, portalInviteCodeExpiresAt: true,
    },
  });
  if (!member) return { ok: false, error: "Socio no encontrado." };
  if (!member.email) return { ok: false, error: "El socio no tiene correo registrado." };
  if (!member.portalInviteCode || !member.portalInviteCodeExpiresAt) {
    return { ok: false, error: "Genera un código antes de enviarlo." };
  }

  const res = await sendPortalInviteEmail({
    email: member.email,
    code: member.portalInviteCode,
    expiresAt: member.portalInviteCodeExpiresAt,
    memberName: `${member.firstName} ${member.lastName}`.trim(),
    origin: (await headers()).get("origin") ?? undefined,
  });

  if (!res.sent) return { ok: false, error: res.error ?? "No se pudo enviar el correo." };
  return { ok: true };
}

export type MemberAccessResult =
  | { ok: true; password: string }
  | { ok: false; error: string };

/**
 * Set a temporary password on a socio's account so an admin can unblock them on
 * the spot. Returns it once, to be read out or pasted into WhatsApp; the socio
 * changes it later from Mi cuenta. Their previous password stops working.
 */
export async function resetMemberPassword(memberId: string): Promise<MemberAccessResult> {
  const actor = await requireAuth();
  if (!can.managePortalAccess(actor)) return { ok: false, error: "No autorizado." };

  const member = await prisma.member.findUnique({
    where: { id: memberId },
    select: { user: { select: { id: true, role: true, supabaseUserId: true } } },
  });
  if (!member) return { ok: false, error: "Socio no encontrado." };
  if (!member.user?.supabaseUserId) {
    return { ok: false, error: "Este socio todavía no activó la app. Envíale una invitación." };
  }
  // Staff accounts are managed in Usuarios by the owner — never from a socio ficha.
  if (member.user.role !== "MEMBER" && !can.manageUsers(actor)) {
    return { ok: false, error: "Esta cuenta es de staff. Pide a Santiago que la resetee." };
  }

  const password = randomTempPassword();
  const admin = createSupabaseAdminClient();
  const { error } = await admin.auth.admin.updateUserById(member.user.supabaseUserId, {
    password,
    email_confirm: true,
  });
  if (error) return { ok: false, error: error.message };

  return { ok: true, password };
}

export type RecoveryLinkResult =
  | { ok: true; link: string; emailed: boolean }
  | { ok: false; error: string };

/**
 * Send the socio a recovery link by email and hand the same link to the admin,
 * so it can also go out by WhatsApp. Lets the socio pick their own password
 * instead of receiving one — the preferred path when they do have email.
 */
export async function sendMemberRecoveryLink(memberId: string): Promise<RecoveryLinkResult> {
  const actor = await requireAuth();
  if (!can.managePortalAccess(actor)) return { ok: false, error: "No autorizado." };

  const member = await prisma.member.findUnique({
    where: { id: memberId },
    select: {
      email: true, firstName: true, lastName: true,
      user: { select: { role: true, supabaseUserId: true } },
    },
  });
  if (!member) return { ok: false, error: "Socio no encontrado." };
  if (!member.email) return { ok: false, error: "El socio no tiene correo registrado." };
  if (!member.user?.supabaseUserId) {
    return { ok: false, error: "Este socio todavía no activó la app. Envíale una invitación." };
  }
  if (member.user.role !== "MEMBER" && !can.manageUsers(actor)) {
    return { ok: false, error: "Esta cuenta es de staff. Pide a Santiago que la resetee." };
  }

  const res = await createPasswordRecovery(member.email, {
    origin: (await headers()).get("origin") ?? undefined,
    memberName: `${member.firstName} ${member.lastName}`.trim(),
  });
  if (!res.ok) return { ok: false, error: res.error };

  return { ok: true, link: res.link, emailed: res.emailed };
}

/**
 * Detach the socio's app account so a fresh invite code can be issued — the fix
 * when the ficha was linked to the wrong email or the socio lost that inbox for
 * good. The User row is deactivated (never deleted, per the soft-delete rule) so
 * the stale login stops working; history stays attached to the Member.
 */
export async function unlinkMemberAccount(
  memberId: string,
): Promise<{ ok: boolean; error?: string }> {
  const actor = await requireAuth();
  if (!can.managePortalAccess(actor)) return { ok: false, error: "No autorizado." };

  const member = await prisma.member.findUnique({
    where: { id: memberId },
    select: { user: { select: { id: true, role: true } } },
  });
  if (!member) return { ok: false, error: "Socio no encontrado." };
  if (!member.user) return { ok: false, error: "Este socio no tiene cuenta vinculada." };
  if (member.user.role !== "MEMBER") {
    return { ok: false, error: "Es una cuenta de staff. Gestiónala en Usuarios." };
  }

  await prisma.$transaction([
    prisma.member.update({
      where: { id: memberId },
      data: { userId: null, portalInviteCode: null, portalInviteCodeExpiresAt: null },
    }),
    prisma.user.update({ where: { id: member.user.id }, data: { active: false } }),
  ]);

  revalidatePath(`/dashboard/socios/${memberId}`);
  return { ok: true };
}
