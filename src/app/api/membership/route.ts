import { NextResponse } from "next/server";
import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/prisma";
import { requireAuth, can, getSedeScope } from "@/lib/auth";
import { recordMembershipExtension } from "@/lib/memberships/extension-alert";

export async function PATCH(request: Request) {
  const user = await requireAuth();
  if (!can.editMembership(user)) {
    return NextResponse.json({ error: "Sin permisos" }, { status: 403 });
  }

  const data = await request.json();

  if (data.startsAt && data.endsAt && data.startsAt > data.endsAt) {
    return NextResponse.json(
      { error: "La fecha de inicio no puede ser posterior al vencimiento." },
      { status: 400 },
    );
  }

  // Same sede rule as the ficha: an admin with a sede only edits socios who
  // train there (primary or secondary).
  const scope = getSedeScope(user);
  const current = await prisma.membership.findFirst({
    where: {
      id: String(data.membershipId ?? ""),
      memberId: String(data.memberId ?? ""),
      ...(scope ? { member: { OR: [{ sede: scope }, { secondarySede: scope }] } } : {}),
    },
    select: {
      endsAt: true,
      plan: { select: { name: true } },
      member: { select: { id: true, firstName: true, lastName: true } },
    },
  });
  if (!current) {
    return NextResponse.json({ error: "Membresía no encontrada." }, { status: 404 });
  }

  // Moving the end date later gives free days: it needs a reason, leaves a
  // note and alerts management, same as the Extender screen.
  const newEndsAt = data.endsAt ? new Date(data.endsAt) : null;
  const extends_ = newEndsAt != null && newEndsAt > current.endsAt;
  const reason = String(data.extensionReason ?? "").replace(/\s+/g, " ").trim();
  if (extends_ && reason.length < 10) {
    return NextResponse.json(
      { error: "Estás alargando el vencimiento: escribe el motivo." },
      { status: 400 },
    );
  }

  const membership = await prisma.membership.update({
    where: { id: data.membershipId },
    data: {
      // planId lets an admin fix a wrongly-assigned plan (e.g. Fitness → Xtreme).
      ...(data.planId ? { planId: data.planId } : {}),
      customPriceCents: data.customPriceCents,
      paymentMethod: data.paymentMethod,
      billingNote: data.billingNote,
      startsAt: data.startsAt ? new Date(data.startsAt) : undefined,
      endsAt: newEndsAt ?? undefined,
    },
  });

  if (extends_ && newEndsAt) {
    await recordMembershipExtension({
      actor: user,
      member: current.member,
      planName: current.plan.name,
      oldEndsAt: current.endsAt,
      newEndsAt,
      reason,
      via: "editor",
    });
  }

  revalidatePath(`/dashboard/socios/${data.memberId}`);
  return NextResponse.json(membership);
}
