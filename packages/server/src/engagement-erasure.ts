import type { MessageDelivery, MessageJob } from "./engagement.js";

/** Why nothing was sent to an erased guest. A code, so it says nothing else about them. */
export const MEMBER_ERASED = "member_erased";

type IsErased = (memberId: string) => boolean;

/** Where a job stands once no delivery is being attempted. Skipped deliveries do not count. */
export function settledStatus(deliveries: readonly MessageDelivery[]): MessageJob["status"] {
  const actionable = deliveries.filter(({ status }) => status !== "skipped");
  if (actionable.every(({ status }) => status === "delivered")) return "completed";
  if (actionable.some(({ status }) => status === "delivered")) return "partial";
  return actionable.every(({ attempts }) => attempts >= 5) ? "failed" : "queued";
}

/** True when the job's words were for erased guests only. A job without recipients is nobody's. */
export function onlyErasedGuests(job: MessageJob, isErased: IsErased): boolean {
  return job.deliveries.length > 0 && job.deliveries.every(({ member_id }) => isErased(member_id));
}

function forgetDelivery(delivery: MessageDelivery): MessageDelivery {
  if (delivery.status === "delivered") return delivery;
  if (delivery.status === "skipped" && delivery.error === MEMBER_ERASED) return delivery;
  return {
    delivery_id: delivery.delivery_id,
    member_id: delivery.member_id,
    status: "skipped",
    attempts: delivery.attempts,
    error: MEMBER_ERASED
  };
}

/**
 * Removes what a job stores about erased guests. Their deliveries keep the
 * member id, the attempts and whether a message went out, so the job still adds
 * up; anything not yet sent is skipped for good. The words are the owner's and
 * stay, unless every recipient was erased. Returns the same job when nothing
 * has to go.
 */
export function withoutErasedGuests(job: MessageJob, isErased: IsErased): MessageJob {
  const deliveries = job.deliveries.map((delivery) =>
    isErased(delivery.member_id) ? forgetDelivery(delivery) : delivery
  );
  const skipped = deliveries.some((delivery, index) => delivery !== job.deliveries[index]);
  const wordless = onlyErasedGuests(job, isErased) && Object.keys(job.content).length > 0;
  if (!skipped && !wordless) return job;
  const forgotten: MessageJob = { ...job, deliveries, ...(wordless ? { content: {} } : {}) };
  // A run in progress settles the status itself when it ends.
  if (!skipped || job.status === "running") return forgotten;
  const status = settledStatus(deliveries);
  return {
    ...forgotten,
    status,
    ...((status === "completed" || status === "failed") && !forgotten.completed_at
      ? { completed_at: new Date().toISOString() }
      : {})
  };
}
