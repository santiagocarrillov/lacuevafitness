import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { requireAuth, can } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { ecuadorDateString } from "@/lib/timezone";
import { PORTAL_GRACE_DAYS } from "@/lib/portal-access";
import { MAX_EXTENSION_DAYS } from "@/lib/memberships/extension-alert";
import { FormPage } from "@/app/dashboard/form-page";
import { ExtendMembershipForm } from "../extend-membership-form";
import { memberBack, scopedMemberWhere } from "../member-scope";

export const dynamic = "force-dynamic";

export default async function ExtenderMembresiaPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ volver?: string }>;
}) {
  const user = await requireAuth();
  if (!can.editMembership(user)) redirect("/dashboard?forbidden=1");
  const { id } = await params;
  const { volver } = await searchParams;

  const member = await prisma.member.findFirst({
    where: scopedMemberWhere(user, id),
    select: {
      id: true, firstName: true, lastName: true,
      memberships: {
        where: { plan: { billingCycle: { not: "ONE_TIME" } } },
        orderBy: { endsAt: "desc" },
        take: 1,
        select: { state: true, endsAt: true, plan: { select: { name: true } } },
      },
    },
  });
  if (!member) notFound();
  const back = memberBack(member.id, volver);
  const latest = member.memberships[0];
  if (!latest) redirect(`/dashboard/socios/${member.id}/membresia/nueva?volver=${encodeURIComponent(back)}`);

  return (
    <FormPage
      title="Extender membresía"
      description={
        <>
          <Link href={`/dashboard/socios/${member.id}`} className="text-primary hover:underline">
            {member.firstName} {member.lastName}
          </Link>
          {` · Recupera días que el socio no pudo usar (reposo médico, viaje aprobado…). ` +
            `Se suman al vencimiento actual y se avisa a gerencia.`}
        </>
      }
    >
      {latest.state === "ACTIVE" || latest.state === "EXPIRED" ? (
        <ExtendMembershipForm
          memberId={member.id}
          backHref={back}
          planName={latest.plan.name}
          currentEnd={ecuadorDateString(latest.endsAt)}
          today={ecuadorDateString()}
          graceDays={PORTAL_GRACE_DAYS}
          maxDays={MAX_EXTENSION_DAYS}
        />
      ) : (
        <p className="text-sm text-muted-foreground">
          La última membresía ({latest.plan.name}) no está pagada ni activa, así que no hay días que recuperar.
        </p>
      )}
    </FormPage>
  );
}
