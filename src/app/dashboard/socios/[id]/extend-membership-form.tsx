"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { extendMembership } from "@/lib/actions/members";

/** yyyy-mm-dd + n days → yyyy-mm-dd (pure calendar math, no timezone drift). */
function addDays(isoDate: string, days: number): string {
  const [y, m, d] = isoDate.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

function human(isoDate: string): string {
  const [y, m, d] = isoDate.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("es-EC", {
    day: "numeric", month: "long", year: "numeric", timeZone: "UTC",
  });
}

/** Full-page "extender membresía": days recognized + reason, alerts management. */
export function ExtendMembershipForm({
  memberId,
  backHref,
  planName,
  currentEnd,
  today,
  graceDays,
  maxDays,
}: {
  memberId: string;
  backHref: string;
  planName: string;
  currentEnd: string; // yyyy-mm-dd (Ecuador)
  today: string; // yyyy-mm-dd (Ecuador)
  graceDays: number;
  maxDays: number;
}) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [days, setDays] = useState("");
  const [reason, setReason] = useState("");

  const n = Math.trunc(Number(days));
  const valid = Number.isFinite(n) && n >= 1 && n <= maxDays;
  const newEnd = valid ? addDays(currentEnd, n) : null;
  // Portal stays open until end + grace; past that the socio still needs to renew.
  const stillLapsed = newEnd != null && addDays(newEnd, graceDays) < today;

  function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!valid) {
      toast.error(`Los días deben estar entre 1 y ${maxDays}.`);
      return;
    }
    startTransition(async () => {
      const res = await extendMembership({ memberId, days: n, reason });
      if (!res.ok) {
        toast.error(res.error);
        return;
      }
      toast.success(`Membresía extendida ${n} día(s). Se avisó a gerencia.`);
      router.push(backHref);
      router.refresh();
    });
  }

  return (
    <form onSubmit={submit} className="space-y-4">
      <div className="text-sm">
        <span className="text-muted-foreground">Plan:</span> {planName} ·{" "}
        <span className="text-muted-foreground">vence:</span> {human(currentEnd)}
      </div>

      <div className="space-y-1">
        <Label htmlFor="days">Días que se reconocen</Label>
        <Input
          id="days"
          type="number"
          inputMode="numeric"
          min={1}
          max={maxDays}
          placeholder="ej: 12"
          value={days}
          onChange={(e) => setDays(e.target.value)}
          className="max-w-32"
          required
        />
        <p className="text-xs text-muted-foreground">
          Solo los días que respalda el certificado o la aprobación. Se suman al vencimiento, no a hoy.
        </p>
      </div>

      <div className="space-y-1">
        <Label htmlFor="reason">Motivo</Label>
        <Input
          id="reason"
          placeholder="ej: reposo médico por lesión de tobillo, certificado del 28 ago"
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          minLength={10}
          required
        />
      </div>

      {newEnd && (
        <div className={`rounded-md border p-3 text-sm ${stillLapsed ? "border-amber-300 bg-amber-50" : "bg-muted/40"}`}>
          Nuevo vencimiento: <strong>{human(newEnd)}</strong>
          {stillLapsed && (
            <p className="mt-1 text-xs text-amber-800">
              Aun así sigue vencida: esos días ya pasaron. Para que vuelva a entrar a la app hay que renovar.
            </p>
          )}
        </div>
      )}

      <p className="text-xs text-muted-foreground">
        Queda una nota en la ficha y gerencia recibe un aviso con el motivo.
      </p>

      <div className="flex gap-2">
        <Button type="submit" disabled={isPending || !valid || reason.trim().length < 10}>
          {isPending ? "Guardando…" : "Extender"}
        </Button>
        <Button type="button" variant="outline" onClick={() => router.push(backHref)}>
          Cancelar
        </Button>
      </div>
    </form>
  );
}
