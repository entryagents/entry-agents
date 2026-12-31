/** Provider idle timers are network-idle fallbacks, never Entry deletion. */
type BoxdIdleObservation = {
  id: string;
  idle?: { suspendAfter: number; hibernateAfter: number };
};

type Timer = "suspendAfter" | "hibernateAfter";

type BoxdIdleApi = {
  setAutoSuspendTimeout(id: string, seconds: number): Promise<void>;
  setAutoHibernateTimeout(id: string, seconds: number): Promise<void>;
};

/** Reconcile against the machine observation already acquired by the caller.
 * Do not add any RPC phases to workspace startup. The SDK uses a minute-long
 * unary deadline, and credential refresh is outside it. Failed writes remain
 * best-effort so users can recover their work. A setter acknowledgement is not
 * verification; the next full connect re-observes the settings before deciding
 * whether to write again. Never touch a destroy timer or log provider payloads.
 */
export async function configureBoxdIdlePolicy(
  api: BoxdIdleApi,
  machine: BoxdIdleObservation,
  expected: Record<Timer, number>,
  onWarn: (message: string) => void,
): Promise<void> {
  const timers: readonly Timer[] = ["suspendAfter", "hibernateAfter"];
  const pending = timers.filter(
    (timer) => machine.idle?.[timer] !== expected[timer],
  );
  const results = await Promise.allSettled(
    pending.map(async (timer) => {
      if (timer === "suspendAfter") {
        await api.setAutoSuspendTimeout(machine.id, expected[timer]);
      } else {
        await api.setAutoHibernateTimeout(machine.id, expected[timer]);
      }
    }),
  );
  const failed = pending.filter((_, i) => results[i]?.status === "rejected");
  if (failed.length > 0) {
    onWarn(
      `[boxd] Idle policy write unconfirmed for machine ${machine.id} (timers=${failed.join(",")})`,
    );
  }
}
